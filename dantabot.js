#!/usr/bin/env node
// ====================================================================
// dantabot — 단타차트 자동 주문 서버판 (Node 18 이상, 외부 패키지 없음)
//  차트와 같은 계산 코드(calc.js)와 같은 기본 설정(DEF)으로 신호를 계산 → 차트 🤖 자동 주문과 같은 규칙으로 주문
//  ① 4시간 BNF: 신호 → 7봉(28시간) 뒤 시장가 · 손절 = 신호 손절가 · 익절 = 평단 ±0.82% 지정가 (수수료 뗀 순익 +0.75%)
//  ② 15분 패트릭 · BNF 반대: 최근 7일 4시간 BNF와 반대 방향 패트릭만 → 7봉 뒤 시장가 · 익절 = 신호 2차 목표 지정가
//  공통: BTC 무기한 · 교차 · Trading 잔고 전부 · 한 번에 한 포지션 (자동 진입은 모두 교차 — 직접 추가한 수량과 한 포지션으로 합쳐짐)
//  명령: node dantabot.js run | setup | status | mode off|alert|live | lev bnf|pat N | on bnf|pat y|n | tg | version
// ====================================================================
"use strict";
// ---- 차트와 같은 신호 계산 (src/calc.js 그대로) ----
// ====================================================================
// 지표 계산 (트레이딩뷰 patrick_box.pine v26을 그대로 옮김)
//  B: 봉 배열 [{t,o,h,l,c,v,dl}]  (t = 봉 시작 시각 ms)
//  nC: 마감된 봉 수 (신호는 마감된 봉에서만, barstate.isconfirmed)
//  P: 설정값, X: 다른 봉 데이터 {smc:{bars,tfMs}|null, dvb:{bars,tfMs}|null}, tfMs: 차트 봉 길이
// ====================================================================
const PC = { red:"#F23645", green:"#4CAF50", blue:"#2962FF", teal:"#089981", gray:"#787B86", orange:"#FF9800",
             purple:"#9C27B0", maroon:"#880E4F", white:"#FFFFFF" };
function col(hex, tr) {             // Pine color.new(c, 투명도 0~100)
  const h = hex.replace("#", ""), r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return "rgba(" + r + "," + g + "," + b + "," + (1 - (tr || 0) / 100).toFixed(3) + ")";
}
const nan = x => x !== x;

function emaA(src, n) { const a = 2 / (n + 1), o = new Float64Array(src.length); let s = NaN;
  for (let i = 0; i < src.length; i++) { const x = src[i]; s = nan(s) ? x : a * x + (1 - a) * s; o[i] = s; } return o; }
function rmaA(src, n, start) { const a = 1 / n, o = new Float64Array(src.length).fill(NaN); let s = NaN, sum = 0, cnt = 0;
  for (let i = start || 0; i < src.length; i++) { const x = src[i];
    if (nan(s)) { sum += x; cnt++; if (cnt === n) { s = sum / n; o[i] = s; } } else { s = a * x + (1 - a) * s; o[i] = s; } } return o; }
function smaA(src, n) { const o = new Float64Array(src.length).fill(NaN); let s = 0;
  for (let i = 0; i < src.length; i++) { s += src[i]; if (i >= n) s -= src[i - n]; if (i >= n - 1) o[i] = s / n; } return o; }
function rsiA(c, n) { const u = new Float64Array(c.length), d = new Float64Array(c.length);
  for (let i = 1; i < c.length; i++) { const ch = c[i] - c[i - 1]; u[i] = Math.max(ch, 0); d[i] = Math.max(-ch, 0); }
  const ru = rmaA(u, n, 1), rd = rmaA(d, n, 1), o = new Float64Array(c.length).fill(NaN);
  for (let i = 0; i < c.length; i++) if (!nan(ru[i])) o[i] = rd[i] === 0 ? 100 : ru[i] === 0 ? 0 : 100 - 100 / (1 + ru[i] / rd[i]);
  return o; }
function atrA(h, l, c, n) { const tr = new Float64Array(c.length);
  for (let i = 0; i < c.length; i++) tr[i] = i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  return rmaA(tr, n, 0); }
function macdH(c) { const f = emaA(c, 12), s = emaA(c, 26), m = new Float64Array(c.length);
  for (let i = 0; i < c.length; i++) m[i] = f[i] - s[i];
  const g = emaA(m, 9), o = new Float64Array(c.length); for (let i = 0; i < c.length; i++) o[i] = m[i] - g[i]; return o; }
// 꼭짓점: i번 봉에서 확정되는 (i-L)번 봉의 고점/저점 값 (좌우 L봉보다 높거나 같음 = 백테스트와 같은 규칙)
function pivA(h, l, L, n) { const ph = new Float64Array(n).fill(NaN), pl = new Float64Array(n).fill(NaN);
  for (let j = L; j + L < n; j++) { let hi = true, lo = true;
    for (let t = j - L; t <= j + L; t++) { if (h[t] > h[j]) hi = false; if (l[t] < l[j]) lo = false; if (!hi && !lo) break; }
    if (hi) ph[j + L] = h[j]; if (lo) pl[j + L] = l[j]; }
  return [ph, pl]; }
function fmtN(x, dp) { return nan(x) ? "–" : x.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }); }
// 가까운 가격끼리 묶어 위아래로 g 간격씩 벌림 (Pine fan)
function fan(ys, g) { const n = ys.length, out = ys.slice(), idx = ys.map((v, i) => i).sort((a, b) => ys[a] - ys[b]); let s0 = 0;
  for (let i = 1; i <= n; i++) { const brk = i === n || ys[idx[i]] - ys[idx[i - 1]] >= g;
    if (brk) { const k = i - s0; if (k > 1) { let m = 0; for (let j = s0; j < i; j++) m += ys[idx[j]]; m /= k;
      for (let j = s0; j < i; j++) out[idx[j]] = m + (j - s0 - (k - 1) / 2) * g; } s0 = i; } }
  return out; }
// 뉴욕 정규장 09:30~16:00, 월~금
const nyFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, weekday: "short", hour: "2-digit", minute: "2-digit" });
function inNY(t) { const p = nyFmt.formatToParts(new Date(t)); let wd = "", hh = 0, mm = 0;
  for (const x of p) { if (x.type === "weekday") wd = x.value; else if (x.type === "hour") hh = +x.value % 24; else if (x.type === "minute") mm = +x.value; }
  if (wd === "Sat" || wd === "Sun") return false; const m = hh * 60 + mm; return m >= 570 && m < 960; }

// ---------- SMC 구조 (smcCalc) : 봉 배열 위에서 계산, 마감된 봉 n개 ----------
function smcCalcA(b, n, L, vm) {
  const h = b.map(x => x.h), l = b.map(x => x.l), c = b.map(x => x.c), v = b.map(x => x.v), tt = b.map(x => x.t);
  const [phv, plv] = pivA(h, l, L, n), va = smaA(v, 20);
  const T = new Int8Array(n), F = new Float64Array(n).fill(NaN), BT = new Float64Array(n).fill(NaN), BB = new Float64Array(n).fill(NaN),
        BTT = new Float64Array(n).fill(NaN), RT = new Float64Array(n).fill(NaN), RB = new Float64Array(n).fill(NaN), RTT = new Float64Array(n).fill(NaN);
  let sh = NaN, shi = 0, shb = true, sw = NaN, swi = 0, swb = true, t = 0, bt = NaN, bb = NaN, bT = NaN, bOn = false, bBorn = 0, rt = NaN, rb = NaN, rT = NaN, rOn = false, rBorn = 0;
  for (let i = 0; i < n; i++) {
    const vaa = i >= 1 ? va[i - 1] : NaN;
    if (!nan(phv[i])) { sh = phv[i]; shi = i - L; shb = false; }
    if (!nan(plv[i])) { sw = plv[i]; swi = i - L; swb = false; }
    if (bOn && (c[i] < bb || i - bBorn > 200)) bOn = false;
    if (rOn && (c[i] > rt || i - rBorn > 200)) rOn = false;
    if (!shb && c[i] > sh) { shb = true; const ch = t <= 0; t = 1;
      if (ch) { rOn = false;
        if (v[i] > vm * vaa) { const nn = Math.min(i - shi, 300); let mn = l[i], mx = h[i], tm = tt[i];
          for (let k = 0; k <= nn && i - k >= 0; k++) if (l[i - k] < mn) { mn = l[i - k]; mx = h[i - k]; tm = tt[i - k]; }
          bt = mx; bb = mn; bT = tm; bOn = true; bBorn = i; } } }
    if (!swb && c[i] < sw) { swb = true; const ch = t >= 0; t = -1;
      if (ch) { bOn = false;
        if (v[i] > vm * vaa) { const nn = Math.min(i - swi, 300); let mx = h[i], mn = l[i], tm = tt[i];
          for (let k = 0; k <= nn && i - k >= 0; k++) if (h[i - k] > mx) { mx = h[i - k]; mn = l[i - k]; tm = tt[i - k]; }
          rt = mx; rb = mn; rT = tm; rOn = true; rBorn = i; } } }
    T[i] = t; F[i] = t > 0 ? (swb ? NaN : sw) : t < 0 ? (shb ? NaN : sh) : NaN;
    if (bOn) { BT[i] = bt; BB[i] = bb; } BTT[i] = bT; if (rOn) { RT[i] = rt; RB[i] = rb; } RTT[i] = rT;
  }
  return { T, F, BT, BB, BTT, RT, RB, RTT };
}

function calc(B, nC, P, X, tfMs) {
  const n = B.length, o = B.map(x => x.o), h = B.map(x => x.h), l = B.map(x => x.l), c = B.map(x => x.c), v = B.map(x => x.v), t = B.map(x => x.t);
  const dl = B.map(x => x.dl), cvd = new Float64Array(n); { let s = 0; for (let i = 0; i < n; i++) { s += dl[i]; cvd[i] = s; } }
  const e25 = emaA(c, 25), r14 = rsiA(c, 14), hist = macdH(c), atr = atrA(h, l, c, 14);
  const R = { e25, r14, cvd, dl, atr, boxes:[], segs:[], labels:[], bg:null, paneSegs:[], events:[], table:null, cur:null, prof:null, sm:null };
  const L = R.labels, S = R.segs, Bx = R.boxes;
  const ev = (i, kind, side, text, d) => R.events.push({ i, t: t[i], kind, side, text, d });
  const dp = P.dp;
  const fmt = x => fmtN(x, dp);

  // ---------- 델타·CVD 괴리 ----------
  let dvLast = 0, dvLastI = -1;
  if (P.showDv) {
    const [dvPH, dvPL] = pivA(h, l, P.dvPiv, nC);
    let dvHi = -1, dvHp = NaN, dvHc = NaN, dvLi = -1, dvLp = NaN, dvLc = NaN;
    for (let i = 0; i < nC; i++) {
      if (!nan(dvPH[i])) { const j = i - P.dvPiv, cv = cvd[j], ph = dvPH[i];
        if (dvHi >= 0 && j - dvHi >= 3 && j - dvHi <= P.dvMax && ph > dvHp && cv < dvHc) {
          S.push({ x1:dvHi, y1:dvHp, x2:j, y2:ph, color:col(PC.red, 30), w:2, st:"dashed" });
          L.push({ x:j, yloc:"above", text:"↘ 매수힘 약함\n가격↑ CVD↓", style:"down", bg:col(PC.red, 55), fg:"#fff", size:"tiny" });
          R.paneSegs.push({ x1:dvHi, y1:dvHc, x2:j, y2:cv, color:col(PC.red, 20), w:2 });
          dvLast = -1; dvLastI = j; }
        dvHi = j; dvHp = ph; dvHc = cv; }
      if (!nan(dvPL[i])) { const j = i - P.dvPiv, cv = cvd[j], pl = dvPL[i];
        if (dvLi >= 0 && j - dvLi >= 3 && j - dvLi <= P.dvMax && pl < dvLp && cv > dvLc) {
          S.push({ x1:dvLi, y1:dvLp, x2:j, y2:pl, color:col(PC.teal, 30), w:2, st:"dashed" });
          L.push({ x:j, yloc:"below", text:"↗ 매도힘 약함\n가격↓ CVD↑", style:"up", bg:col(PC.teal, 45), fg:"#fff", size:"tiny" });
          R.paneSegs.push({ x1:dvLi, y1:dvLc, x2:j, y2:cv, color:col(PC.teal, 20), w:2 });
          dvLast = 1; dvLastI = j; }
        dvLi = j; dvLp = pl; dvLc = cv; }
    }
  }

  // ---------- SMC 지도 ----------
  const smT = new Int8Array(n), smF = new Float64Array(n).fill(NaN), smBt = new Float64Array(n).fill(NaN), smBb = new Float64Array(n).fill(NaN),
        smBT = new Float64Array(n).fill(NaN), smRt = new Float64Array(n).fill(NaN), smRb = new Float64Array(n).fill(NaN), smRT = new Float64Array(n).fill(NaN);
  let smName = "";
  if (P.smcOn) {
    const useH = X.smc && X.smc.tfMs > tfMs;
    const sb = useH ? X.smc.bars : B, sn = useH ? X.smc.bars.length - (X.smc.lastOpen ? 1 : 0) : nC;
    const r = smcCalcA(sb, sn, P.smcLen, P.smcVol);
    const tfS = (useH ? X.smc.tfMs : tfMs) / 1000;
    smName = (tfS >= 86400 ? tfS / 86400 + "일" : tfS >= 3600 ? tfS / 3600 + "시간" : tfS >= 60 ? tfS / 60 + "분" : tfS + "초") + " 구조";
    let k = -1;
    for (let i = 0; i < n; i++) {
      let s = -1;
      if (!useH) s = i < nC ? i : nC - 1;
      else { const te = t[i] + tfMs; while (k + 1 < sn && sb[k + 1].t + X.smc.tfMs <= te) k++; s = k; }   // 마감된 상위 봉만 (다시 그려지지 않음)
      if (s < 0) continue;
      smT[i] = r.T[s]; smF[i] = r.F[s]; smBt[i] = r.BT[s]; smBb[i] = r.BB[s]; smBT[i] = r.BTT[s]; smRt[i] = r.RT[s]; smRb[i] = r.RB[s]; smRT[i] = r.RTT[s];
    }
    if (P.smcBg) R.bg = smT;
    const idxOf = tm => { let lo = 0, hi = n - 1; if (tm <= t[0]) return 0; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < tm) lo = m + 1; else hi = m; } return lo; };
    let fl = null, flLab = null, bxB = null, bxR = null;
    for (let i = 1; i < n; i++) {
      if (smT[i] !== smT[i - 1] && smT[i] !== 0 && smT[i - 1] !== 0)
        L.push({ x:i, yloc:smT[i] > 0 ? "below" : "above", text:smT[i] > 0 ? "▲ 상승 전환" : "▼ 하락 전환", style:smT[i] > 0 ? "up" : "down",
                 bg:col(smT[i] > 0 ? PC.blue : PC.red, 75), fg:smT[i] > 0 ? PC.blue : PC.red, size:"tiny" });
      if (!nan(smF[i])) {
        if (!fl || nan(smF[i - 1]) || smF[i] !== smF[i - 1] || smT[i] !== smT[i - 1]) {
          if (fl) fl.x2 = i;
          fl = { x1:i, y1:smF[i], x2:i + 3, y2:smF[i], color:col(smT[i] > 0 ? PC.red : PC.blue, 35), w:1, st:"dashed" }; S.push(fl);
          flLab = { x:i + 3, y:smF[i], text:(smT[i] > 0 ? "하락 전환선 " : "상승 전환선 ") + fmt(smF[i]), style:"left", bg:col(smT[i] > 0 ? PC.red : PC.blue, 85), fg:smT[i] > 0 ? PC.red : PC.blue, size:"tiny" };
        } else { fl.x2 = i + 3; flLab.x = i + 3; }
      } else if (!nan(smF[i - 1]) && fl) { fl.x2 = i; flLab = null; fl = null; }
      if (!nan(smBt[i])) {
        if (!bxB || nan(smBt[i - 1]) || smBt[i] !== smBt[i - 1]) { bxB = { x1:idxOf(smBT[i]), x2:i + 3, y1:smBt[i], y2:smBb[i], fill:col(PC.blue, 85), stroke:col(PC.blue, 55), text:"매물대 (" + smName + ")", tc:col(PC.blue, 15) }; Bx.push(bxB); }
        else bxB.x2 = i + 3;
      } else if (!nan(smBt[i - 1]) && bxB) { bxB.x2 = i; bxB = null; }
      if (!nan(smRt[i])) {
        if (!bxR || nan(smRt[i - 1]) || smRt[i] !== smRt[i - 1]) { bxR = { x1:idxOf(smRT[i]), x2:i + 3, y1:smRt[i], y2:smRb[i], fill:col(PC.red, 85), stroke:col(PC.red, 55), text:"매물대 (" + smName + ")", tc:col(PC.red, 15) }; Bx.push(bxR); }
        else bxR.x2 = i + 3;
      } else if (!nan(smRt[i - 1]) && bxR) { bxR.x2 = i; bxR = null; }
    }
    if (flLab) L.push(flLab);
  }
  const smOk = (i, s) => !P.smcOn || !P.smcFilt || smT[i] === 0 || smT[i] === s;

  // ---------- 패트릭 박스 ----------
  const pst = new Int8Array(n), ptop = new Float64Array(n).fill(NaN), pbot = new Float64Array(n).fill(NaN), pH = new Float64Array(n).fill(NaN);
  const sig = new Array(n).fill(null);
  if (P.patOn !== false) {                                  // 패트릭 끄면 상자·신호·포지션 전부 안 그림
    const [ph, pl] = pivA(h, l, P.pivLen, nC);
    let state = 0, d = 0, v1i = -1, v1p = NaN, v2i = -1, v2p = NaN, start = -1, top = NaN, bot = NaN, H = NaN;
    let boDir = 0, boI = -1, boC = NaN, retest = false, ext = NaN, armL = false, armS = false, bxs = null;
    const hiBetween = (from, i, lag) => { let m = h[i - lag]; for (let k = lag; k <= i - from; k++) m = Math.max(m, h[i - k]); return m; };
    const loBetween = (from, i, lag) => { let m = l[i - lag]; for (let k = lag; k <= i - from; k++) m = Math.min(m, l[i - k]); return m; };
    const lowest = (i, len, off) => { let m = Infinity; for (let k = off; k < off + len && i - k >= 0; k++) m = Math.min(m, l[i - k]); return m; };
    const highest = (i, len, off) => { let m = -Infinity; for (let k = off; k < off + len && i - k >= 0; k++) m = Math.max(m, h[i - k]); return m; };
    const activate = (i, j, pv) => {
      top = hiBetween(v1i, i, P.pivLen); bot = loBetween(v1i, i, P.pivLen); H = top - bot;
      state = 2; start = i; boDir = 0; armL = false; armS = false;
      bxs = [{ x1:v1i, x2:i, y1:top, y2:bot, fill:col(PC.gray, 92), stroke:col(PC.gray, 70) },
             { x1:v1i, x2:i, y1:top, y2:top - 0.2 * H, fill:col("#7cc7d9", 82) },
             { x1:v1i, x2:i, y1:bot + 0.2 * H, y2:bot, fill:col("#e5b84b", 82) }];
      Bx.push(...bxs);
      L.push({ x:v1i, y:v1p, text:"1", style:"none", fg:PC.purple, size:"small" }, { x:v2i, y:v2p, text:"2", style:"none", fg:PC.purple, size:"small" },
             { x:j, y:pv, text:"3", style:"none", fg:PC.purple, size:"small" });
    };
    for (let i = 0; i < nC; i++) {
      const a = atr[i];
      if (!nan(a) && a > 0) {
        const j = i - P.pivLen, atrJ = j >= 0 ? atr[j] : NaN;
        if (!nan(ph[i])) {
          const loPole = lowest(i, P.poleBars + 1, P.pivLen);
          if (state !== 2 && ph[i] - loPole >= P.pole * atrJ) { state = 1; d = 1; v1i = j; v1p = ph[i]; v2i = -1; }
          else if (state === 1 && d === 1) {
            if (v2i < 0) { if (ph[i] > v1p) { v1i = j; v1p = ph[i]; } }
            else { const Hc = v1p - v2p; if (ph[i] >= v1p - 0.25 * Hc && i - v1i < 2500) activate(i, j, ph[i]); }
          } else if (state === 1 && d === -1) {
            if (v2i < 0) { if (j > v1i && ph[i] - v1p >= P.minH * atrJ) { v2i = j; v2p = ph[i]; } }
            else if (ph[i] > v2p) { v2i = j; v2p = ph[i]; }
          }
        }
        if (!nan(pl[i])) {
          const hiPole = highest(i, P.poleBars + 1, P.pivLen);
          if (state !== 2 && hiPole - pl[i] >= P.pole * atrJ) { state = 1; d = -1; v1i = j; v1p = pl[i]; v2i = -1; }
          else if (state === 1 && d === -1) {
            if (v2i < 0) { if (pl[i] < v1p) { v1i = j; v1p = pl[i]; } }
            else { const Hc = v2p - v1p; if (pl[i] <= v1p + 0.25 * Hc && i - v1i < 2500) activate(i, j, pl[i]); }
          } else if (state === 1 && d === 1) {
            if (v2i < 0) { if (j > v1i && v1p - pl[i] >= P.minH * atrJ) { v2i = j; v2p = pl[i]; } }
            else if (pl[i] < v2p) { v2i = j; v2p = pl[i]; }
          }
        }
        if (state === 2 && i > start) {
          bxs.forEach(b => b.x2 = i);
          if (i - start > P.maxAge || c[i] > top + H || c[i] < bot - H) state = 0;
          else {
            const topz = top - 0.2 * H, botz = bot + 0.2 * H; let handled = false;
            const low3 = lowest(i, 3, 0), high3 = highest(i, 3, 0);
            if (boDir === 0) {
              if (c[i] > top + 0.1 * a) { boDir = 1; boI = i; boC = c[i]; retest = false; ext = h[i]; handled = true; }
              else if (c[i] < bot - 0.1 * a) { boDir = -1; boI = i; boC = c[i]; retest = false; ext = l[i]; handled = true; }
            } else {
              handled = true;
              if (boDir === 1) { ext = Math.max(ext, h[i]);
                if (c[i] < top - 0.1 * H) {
                  if (!P.useDelta || dl[i] < 0) { const sl = ext + 0.1 * a, tp = botz;
                    if ((c[i] - tp) / (sl - c[i]) >= 1.0 && P.showF) sig[i] = { s:-1, k:"F", sl, tp }; }
                  boDir = 0;
                } else {
                  if (l[i] <= top + 0.3 * a) retest = true;
                  if (retest && c[i] > boC && i > boI) {
                    if (!P.useDelta || dl[i] > 0) { const sl = loBetween(boI, i, 0) - 0.1 * a;
                      if (c[i] - sl > 0 && P.showB) sig[i] = { s:1, k:"B", sl, tp:c[i] + 3 * (c[i] - sl) }; }
                    state = 0;
                  } else if (i - boI > 6) state = 0;
                }
              } else { ext = Math.min(ext, l[i]);
                if (c[i] > bot + 0.1 * H) {
                  if (!P.useDelta || dl[i] > 0) { const sl = ext - 0.1 * a, tp = topz;
                    if ((tp - c[i]) / (c[i] - sl) >= 1.0 && P.showF) sig[i] = { s:1, k:"F", sl, tp }; }
                  boDir = 0;
                } else {
                  if (h[i] >= bot - 0.3 * a) retest = true;
                  if (retest && c[i] < boC && i > boI) {
                    if (!P.useDelta || dl[i] < 0) { const sl = hiBetween(boI, i, 0) + 0.1 * a;
                      if (sl - c[i] > 0 && P.showB) sig[i] = { s:-1, k:"B", sl, tp:c[i] - 3 * (sl - c[i]) }; }
                    state = 0;
                  } else if (i - boI > 6) state = 0;
                }
              }
            }
            if (!handled && H >= P.minH * a && i >= 1) {
              const bullEng = c[i] > o[i] && c[i - 1] < o[i - 1] && c[i] >= o[i - 1] && o[i] <= c[i - 1];
              const bearEng = c[i] < o[i] && c[i - 1] > o[i - 1] && c[i] <= o[i - 1] && o[i] >= c[i - 1];
              if (l[i] <= botz && c[i] < bot + 0.5 * H && bullEng && (!P.useDelta || dl[i] > 0)) { const sl = Math.min(low3, bot) - 0.1 * a;
                if ((topz - c[i]) / (c[i] - sl) >= 1.5 && P.showR) sig[i] = { s:1, k:"R", sl, tp:topz }; }
              if (h[i] >= topz && c[i] > top - 0.5 * H && bearEng && (!P.useDelta || dl[i] < 0)) { const sl = Math.max(high3, top) + 0.1 * a;
                if ((c[i] - botz) / (sl - c[i]) >= 1.5 && P.showR) sig[i] = { s:-1, k:"R", sl, tp:botz }; }
              if (armS && c[i] < o[i]) { const sl = Math.max(high3, top) + 0.1 * a;
                if ((c[i] - botz) / (sl - c[i]) >= 1.5 && P.showA) sig[i] = { s:-1, k:"A", sl, tp:botz }; }
              if (armL && c[i] > o[i]) { const sl = Math.min(low3, bot) - 0.1 * a;
                if ((topz - c[i]) / (c[i] - sl) >= 1.5 && P.showA) sig[i] = { s:1, k:"A", sl, tp:topz }; }
              armS = h[i] >= topz && c[i] > o[i] && dl[i] < 0;
              armL = l[i] <= botz && c[i] < o[i] && dl[i] > 0;
            }
          }
        }
      }
      pst[i] = state; ptop[i] = top; pbot[i] = bot; pH[i] = H;
    }
  }

  // ---------- 패트릭 포지션 관리 (분할 익절·손절 이동) ----------
  const holdMax = Math.max(1, Math.floor(3 * 86400000 / tfMs));
  const evt = (i, y, txt, cc) => L.push({ x:i, y, text:txt, style:"left", bg:col(cc, 35), fg:"#fff", size:"tiny" });
  const hl = (i, y, cc, w, st) => { const s = { x1:i, y1:y, x2:i + 1, y2:y, color:cc, w, st }; S.push(s); return s; };
  const tag = (i, y, txt, bgc, fg) => { const s = { x:i + 1, y, text:txt, style:"left", bg:col(bgc, 82), fg, size:"tiny" }; L.push(s); return s; };
  const cn = (i, y, cc) => { const s = { x1:i + 1, y1:y, x2:i + 4, y2:y, color:col(cc, 45), w:1, st:"dotted" }; S.push(s); return s; };
  let pS = 0, pK = "", pB = false, pStage = 0, pBar = -1, pE = NaN, pSL = NaN, pT1 = NaN, pT2 = NaN, pT3 = NaN;
  let ln = {}, lb = {}, cnn = {};
  const endL = (i, ...ks) => ks.forEach(k => { if (ln[k]) ln[k].x2 = i; });
  for (let i = 0; i < nC; i++) {
    if (pS !== 0 && i > pBar) {
      const hitSL = pS > 0 ? l[i] <= pSL : h[i] >= pSL;
      if (hitSL) { const why = pStage === 1 ? "손절" : pStage === 2 ? "본전 청산" : "1차가 청산";
        evt(i, pSL, why, pStage === 1 ? PC.red : PC.gray); ev(i, "패트릭", 0, "패트릭 " + why + " " + fmt(pSL)); endL(i, "E", "SL", "T1", "T2", "T3"); pS = 0; }
      else if (i - pBar >= holdMax) { evt(i, c[i], "시간 청산", PC.gray); ev(i, "패트릭", 0, "패트릭 3일 경과 시간 청산 " + fmt(c[i])); endL(i, "E", "SL", "T1", "T2", "T3"); pS = 0; }
      else {
        if (pStage === 1 && (pS > 0 ? h[i] >= pT1 : l[i] <= pT1)) {
          evt(i, pT1, "½ 익절 · 손절→본전", PC.green); ev(i, "패트릭", 0, "패트릭 1차 절반 익절 " + fmt(pT1) + ", 손절을 진입가 " + fmt(pE) + "로");
          endL(i, "T1", "SL"); pSL = pE; pStage = 2;
          ln.SL = hl(i, pSL, col(PC.red, 25), 2, "solid"); lb.SL = tag(i, pSL, "패트릭 손절(본전) " + fmt(pSL), PC.red, col(PC.red, 10)); cnn.SL = cn(i, pSL, PC.red);
        }
        if (pStage === 2 && (pS > 0 ? h[i] >= pT2 : l[i] <= pT2)) {
          if (pB) { evt(i, pT2, "¼ 익절 · 손절→1차가", PC.green); ev(i, "패트릭", 0, "패트릭 2차 익절(남은 것의 절반) " + fmt(pT2) + ", 손절을 1차가 " + fmt(pT1) + "로");
            endL(i, "T2", "SL"); pSL = pT1; pStage = 3;
            ln.SL = hl(i, pSL, col(PC.red, 25), 2, "solid"); lb.SL = tag(i, pSL, "패트릭 손절(1차가) " + fmt(pSL), PC.red, col(PC.red, 10)); cnn.SL = cn(i, pSL, PC.red); }
          else { evt(i, pT2, "전익", PC.green); ev(i, "패트릭", 0, "패트릭 목표 도달 전익 " + fmt(pT2)); endL(i, "E", "SL", "T2"); pS = 0; }
        }
        if (pStage === 3 && pS !== 0 && (pS > 0 ? h[i] >= pT3 : l[i] <= pT3)) { evt(i, pT3, "3차 전익", PC.green); ev(i, "패트릭", 0, "패트릭 3차 목표 전익 " + fmt(pT3)); endL(i, "E", "SL", "T3"); pS = 0; }
      }
    }
    const sg = sig[i];
    if (sg) {
      const same = pS === sg.s, okP = smOk(i, sg.s);
      L.push({ x:i, yloc:sg.s > 0 ? "below" : "above", text:(sg.s > 0 ? "롱 " : "숏 ") + sg.k + (same ? " (보유중)" : !okP ? " (구조 반대)" : ""), style:sg.s > 0 ? "up" : "down",
               bg:same || !okP ? col(PC.gray, 50) : sg.s > 0 ? col(PC.green, 30) : col(PC.red, 30), fg:"#fff", size:"small" });
      let doOpen = pS === 0 && okP;
      if (pS === -sg.s && okP) { evt(i, c[i], "반대신호 청산", PC.orange); ev(i, "패트릭", 0, "패트릭 반대 신호로 시장가 청산 " + fmt(c[i])); endL(i, "E", "SL", "T1", "T2", "T3"); pS = 0; doOpen = P.flip; }
      if (doOpen) {
        pS = sg.s; pK = sg.k; pB = sg.k === "B"; pStage = 1; pBar = i; pE = c[i];
        pSL = sg.sl - sg.s * P.padPct / 100 * c[i]; pT2 = sg.tp; pT1 = c[i] + 0.5 * (sg.tp - c[i]);
        pT3 = pB ? c[i] + sg.s * P.tp3Mult * Math.abs(c[i] - sg.sl) : NaN;
        ln = { E:hl(i, pE, col(PC.gray, 25), 1, "dashed"), SL:hl(i, pSL, col(PC.red, 25), 2, "solid"), T1:hl(i, pT1, col(PC.green, 45), 2, "dotted"),
               T2:hl(i, pT2, col(PC.green, 25), 2, "solid"), T3:pB ? hl(i, pT3, col(PC.teal, 25), 2, "solid") : null };
        const pn = "패트릭 " + sg.k + " ";
        lb = { E:tag(i, pE, pn + "진입 " + fmt(pE), PC.gray, PC.gray), SL:tag(i, pSL, pn + "손절 " + fmt(pSL), PC.red, col(PC.red, 10)),
               T1:tag(i, pT1, pn + "1차(절반) " + fmt(pT1), PC.green, "#1b5e20"), T2:tag(i, pT2, pn + (pB ? "2차(남은 절반의 절반) " : "2차(전익) ") + fmt(pT2), PC.green, "#1b5e20"),
               T3:pB ? tag(i, pT3, pn + "3차(전익) " + fmt(pT3), PC.teal, "#00695c") : null };
        cnn = { E:cn(i, pE, PC.gray), SL:cn(i, pSL, PC.red), T1:cn(i, pT1, PC.green), T2:cn(i, pT2, PC.green), T3:pB ? cn(i, pT3, PC.teal) : null };
        ev(i, "패트릭", sg.s, (sg.s > 0 ? "패트릭 롱 " : "패트릭 숏 ") + sg.k + " 진입 " + fmt(pE) + " · 손절 " + fmt(pSL) + " · 1차(절반) " + fmt(pT1) +
           " · 2차" + (pB ? "(남은 절반의 절반) " : "(전익) ") + fmt(pT2) + (pB ? " · 3차(전익) " + fmt(pT3) : ""), { e:pE, sl:pSL, tp:pT2, t1:pT1 });
      } else if (!same && !okP) ev(i, "패트릭", sg.s, "패트릭 " + (sg.s > 0 ? "롱 " : "숏 ") + sg.k + " (구조 반대 → 진입 안 함)");
    }
    if (pS !== 0) {
      const ys = [], ks = [];
      ln.E.x2 = i + 1; ln.SL.x2 = i + 1; ys.push(pE, pSL); ks.push("E", "SL");
      if (pStage === 1) { ln.T1.x2 = i + 1; ys.push(pT1); ks.push("T1"); }
      if (pStage <= 2) { ln.T2.x2 = i + 1; ys.push(pT2); ks.push("T2"); }
      if (pB && pStage <= 3) { ln.T3.x2 = i + 1; ys.push(pT3); ks.push("T3"); }
      const dy = fan(ys, P.tagGap * atr[i]);
      ks.forEach((k, q) => { if (lb[k]) { lb[k].x = i + 4; lb[k].y = dy[q]; } if (cnn[k]) { cnn[k].x1 = i + 1; cnn[k].y1 = ys[q]; cnn[k].x2 = i + 4; cnn[k].y2 = dy[q]; } });
    }
  }
  R.pos = pS !== 0 ? { s:pS, k:pK, stage:pStage, e:pE, sl:pSL, t1:pT1, t2:pT2, t3:pT3 } : null;

  // 파비오·BNF 신호 선
  const sigLines = (i, nm, en, sl, tp, t1, base) => {
    const x2 = i + 20, has1 = !nan(t1);
    S.push({ x1:i, y1:en, x2, y2:en, color:col(base, 35), w:1, st:"dotted" }, { x1:i, y1:sl, x2, y2:sl, color:col(PC.red, 35), w:2, st:"dashed" },
           { x1:i, y1:tp, x2, y2:tp, color:col(PC.green, 35), w:2, st:"dashed" });
    if (has1) S.push({ x1:i, y1:t1, x2, y2:t1, color:col(PC.green, 50), w:2, st:"dotted" });
    const ys = [en, sl, tp]; if (has1) ys.push(t1);
    const dy = fan(ys, P.tagGap * atr[i]);
    S.push({ x1:x2, y1:en, x2:x2 + 3, y2:dy[0], color:col(base, 45), w:1, st:"dotted" }, { x1:x2, y1:sl, x2:x2 + 3, y2:dy[1], color:col(PC.red, 45), w:1, st:"dotted" },
           { x1:x2, y1:tp, x2:x2 + 3, y2:dy[2], color:col(PC.green, 45), w:1, st:"dotted" });
    L.push({ x:x2 + 3, y:dy[0], text:nm + " 진입 " + fmt(en), style:"left", bg:col(base, 80), fg:col(base, 10), size:"tiny" },
           { x:x2 + 3, y:dy[1], text:nm + " 손절 " + fmt(sl), style:"left", bg:col(PC.red, 80), fg:col(PC.red, 10), size:"tiny" },
           { x:x2 + 3, y:dy[2], text:nm + (has1 ? " 2차(나머지) " : " 목표 ") + fmt(tp), style:"left", bg:col(PC.green, 80), fg:"#1b5e20", size:"tiny" });
    if (has1) { S.push({ x1:x2, y1:t1, x2:x2 + 3, y2:dy[3], color:col(PC.green, 45), w:1, st:"dotted" });
      L.push({ x:x2 + 3, y:dy[3], text:nm + " 1차(절반) " + fmt(t1), style:"left", bg:col(PC.green, 85), fg:"#1b5e20", size:"tiny" }); }
  };

  // ---------- BNF ----------
  if (P.showN) {
    let nArmL = -1, nLow = NaN, nArmS = -1, nHigh = NaN;
    for (let i = 1; i < nC; i++) {
      if (c[i] <= e25[i] * (1 - P.nDev / 100) && r14[i] < 30) { if (nArmL < 0) nLow = l[i]; nArmL = i; }
      if (nArmL >= 0) { nLow = Math.min(nLow, l[i]);
        if (i - nArmL > P.nWin) nArmL = -1;
        else if (hist[i] > 0 && hist[i - 1] <= 0) {
          if (c[i] > nLow) { const tpN = c[i] + 3 * (c[i] - nLow);
            L.push({ x:i, yloc:"below", text:"BNF 롱", style:"up", bg:col(PC.blue, 30), fg:"#fff", size:"small" });
            sigLines(i, "BNF", c[i], nLow, tpN, NaN, PC.blue);
            ev(i, "BNF", 1, "BNF 역추세 롱 " + fmt(c[i]) + " · 손절(직전 저점) " + fmt(nLow) + " · 익절(3배) " + fmt(tpN), { e:c[i], sl:nLow, tp:tpN }); }
          nArmL = -1; } }
      if (P.nShort) {
        if (c[i] >= e25[i] * (1 + P.nDev / 100) && r14[i] > 70) { if (nArmS < 0) nHigh = h[i]; nArmS = i; }
        if (nArmS >= 0) { nHigh = Math.max(nHigh, h[i]);
          if (i - nArmS > P.nWin) nArmS = -1;
          else if (hist[i] < 0 && hist[i - 1] >= 0) {
            if (c[i] < nHigh) { const tpN = c[i] - 3 * (nHigh - c[i]);
              L.push({ x:i, yloc:"above", text:"BNF 숏", style:"down", bg:col(PC.maroon, 30), fg:"#fff", size:"small" });
              sigLines(i, "BNF", c[i], nHigh, tpN, NaN, PC.maroon);
              ev(i, "BNF", -1, "BNF 역추세 숏 " + fmt(c[i]) + " · 손절(직전 고점) " + fmt(nHigh) + " · 익절(3배) " + fmt(tpN), { e:c[i], sl:nHigh, tp:tpN }); }
            nArmS = -1; } }
      }
    }
  }

  // ---------- 파비오 ----------
  if (P.showFb) {
    const vavg = smaA(v, 240), [fPH, fPL] = pivA(h, l, P.fPiv, nC), hlc3 = B.map(x => (x.h + x.l + x.c) / 3);
    const prof = new Float64Array(200);
    let fA = -1, fD = 0, fBase = NaN, fStep = NaN, fVsum = 0, fPk = 0, fExt = NaN, fCvdA = NaN, fVavgA = NaN, fPoc = NaN, fG = 3, pocLn = null;
    for (let i = 0; i < nC; i++) {
      let newA = -1, nd = 0;
      if (!nan(fPL[i])) { newA = i - P.fPiv; nd = 1; }
      if (!nan(fPH[i]) && (newA < 0 || i - P.fPiv > newA)) { newA = i - P.fPiv; nd = -1; }
      let fresh = false;
      if (newA >= 0 && atr[i - P.fPiv] > 0) {
        fresh = true; fA = newA; fD = nd; fStep = atr[i - P.fPiv] * 0.2;
        const anc = nd > 0 ? l[i - P.fPiv] : h[i - P.fPiv];
        fBase = anc - 100 * fStep; prof.fill(0); fVsum = 0; fPk = 0; fExt = anc; fCvdA = cvd[i - P.fPiv]; fVavgA = vavg[i - P.fPiv];
        for (let k = P.fPiv; k >= 1; k--) { const bi = Math.floor((hlc3[i - k] - fBase) / fStep);
          if (bi >= 0 && bi < 200) { prof[bi] += v[i - k]; if (prof[bi] > prof[fPk]) fPk = bi; }
          fVsum += v[i - k]; fExt = nd > 0 ? Math.min(fExt, l[i - k]) : Math.max(fExt, h[i - k]); }
      }
      if (fA >= 0) {
        const bi = Math.floor((hlc3[i] - fBase) / fStep);
        if (bi >= 0 && bi < 200) { prof[bi] += v[i]; if (prof[bi] > prof[fPk]) fPk = bi; }
        fVsum += v[i]; fExt = fD > 0 ? Math.min(fExt, l[i]) : Math.max(fExt, h[i]);
        fPoc = fBase + (fPk + 0.5) * fStep;
        const age = i - fA, rv = fVavgA > 0 ? fVsum / (age + 1) / fVavgA : 0;
        fG = rv >= 1.5 ? 1 : rv >= 1.0 ? 2 : 3;
        const fCol = fD > 0 ? col("#26a69a", 40) : col("#9c27b0", 40);
        if (fresh) { pocLn = { x1:fA, y1:fPoc, x2:i, y2:fPoc, color:fCol, w:2, st:"solid" }; S.push(pocLn); }
        else if (age <= 500 && pocLn) { pocLn.y1 = pocLn.y2 = fPoc; pocLn.x2 = i; }
        const inS = !P.fSess || inNY(t[i]);
        const gName = fG === 1 ? "A" : fG === 2 ? "B" : "C", wName = fG === 1 ? "100%" : fG === 2 ? "67%" : "50%";
        if (age <= 500 && age >= 3 && inS && i >= 3) {
          if (fD > 0 && c[i] > fPoc && c[i - 1] <= fPoc && cvd[i - 1] < fCvdA && cvd[i] > cvd[i - 3] && c[i] > fExt) {
            const tpF = c[i] + P.fRR * (c[i] - fExt);
            let t1F = pst[i] === 2 && c[i] >= pbot[i] && c[i] <= ptop[i] ? ptop[i] - 0.2 * pH[i] : NaN;
            if (!nan(t1F) && !(t1F > c[i] && t1F < tpF)) t1F = NaN;
            const okF = smOk(i, 1);
            L.push({ x:i, yloc:"below", text:"파비오 롱 " + gName + (!okF ? " (구조 반대)" : P.smcOn && smT[i] !== 0 ? " ✓" : ""), style:"up", bg:okF ? col("#00897b", 30) : col(PC.gray, 50), fg:"#fff", size:"small" });
            if (okF) { sigLines(i, "파비오", c[i], fExt, tpF, t1F, "#00897b");
              ev(i, "파비오", 1, "파비오 롱 " + gName + "셋업(비중 " + wName + ") " + fmt(c[i]) + " · 손절(전저점) " + fmt(fExt) +
                 (nan(t1F) ? " · 익절 " + fmt(tpF) : " · 1차(절반, 박스 파란 구역) " + fmt(t1F) + " · 2차(나머지) " + fmt(tpF) + " · 손절 그대로"), { e:c[i], sl:fExt, tp:tpF, t1:t1F }); }
          }
          if (fD < 0 && c[i] < fPoc && c[i - 1] >= fPoc && cvd[i - 1] > fCvdA && cvd[i] < cvd[i - 3] && c[i] < fExt) {
            const tpF = c[i] - P.fRR * (fExt - c[i]);
            let t1F = pst[i] === 2 && c[i] >= pbot[i] && c[i] <= ptop[i] ? pbot[i] + 0.2 * pH[i] : NaN;
            if (!nan(t1F) && !(t1F < c[i] && t1F > tpF)) t1F = NaN;
            const okF = smOk(i, -1);
            L.push({ x:i, yloc:"above", text:"파비오 숏 " + gName + (!okF ? " (구조 반대)" : P.smcOn && smT[i] !== 0 ? " ✓" : ""), style:"down", bg:okF ? col("#6a1b9a", 30) : col(PC.gray, 50), fg:"#fff", size:"small" });
            if (okF) { sigLines(i, "파비오", c[i], fExt, tpF, t1F, "#6a1b9a");
              ev(i, "파비오", -1, "파비오 숏 " + gName + "셋업(비중 " + wName + ") " + fmt(c[i]) + " · 손절(전고점) " + fmt(fExt) +
                 (nan(t1F) ? " · 익절 " + fmt(tpF) : " · 1차(절반, 박스 노란 구역) " + fmt(t1F) + " · 2차(나머지) " + fmt(tpF) + " · 손절 그대로"), { e:c[i], sl:fExt, tp:tpF, t1:t1F }); }
          }
        }
      }
    }
    // 최근 볼륨 프로파일 막대 (5칸씩 묶어 40줄)
    if (P.fDraw && fA >= 0) {
      let mx = 0; const rows = [];
      for (let r = 0; r < 40; r++) { let sm = 0; for (let q = 0; q < 5; q++) sm += prof[r * 5 + q]; rows.push(sm); mx = Math.max(mx, sm); }
      const wMax = Math.max(5, Math.min(60, nC - 1 - fA)), pc = fD > 0 ? "#26a69a" : "#9c27b0";
      if (mx > 0) rows.forEach((sm, r) => { if (sm > 0) { const w = Math.max(1, Math.floor(sm / mx * wMax));
        Bx.push({ x1:fA, x2:fA + w, y1:fBase + (r * 5 + 5) * fStep, y2:fBase + r * 5 * fStep, fill:col(pc, 86) }); } });
      L.push({ x:fA, y:fExt, text:(fD > 0 ? "상승 프로파일 " : "하락 프로파일 ") + (fG === 1 ? "A" : fG === 2 ? "B" : "C") + " · POC " + fmt(fPoc),
               style:fD > 0 ? "up" : "down", bg:col(pc, 45), fg:"#fff", size:"tiny" });
    }
  }

  // ---------- 현재 캔들 EMA25 이격 라벨 (마지막 봉 = 진행 중 봉) ----------
  const last = n - 1;
  if (P.showDvT && n > 30) {
    let eB = e25[last], rB = r14[last], tfN = "";
    const sameTf = !(X.dvb && X.dvb.tfMs !== tfMs);
    if (!sameTf) { const db = X.dvb.bars, cc = db.map(x => x.c); cc[cc.length - 1] = c[last];
      eB = emaA(cc, 25)[cc.length - 1]; rB = rsiA(cc, 14)[cc.length - 1];
      const s = X.dvb.tfMs / 1000; tfN = s >= 86400 ? s / 86400 + "일 " : s >= 3600 ? s / 3600 + "시간 " : s / 60 + "분 "; }
    const dB = (c[last] / eB - 1) * 100, dCh = (c[last] / e25[last] - 1) * 100;
    const ND = P.nDevLab != null ? P.nDevLab : P.nDev;    // 이격 기준: 라벨에 쓰는 봉 기준
    const tL = dB <= -ND && rB < 30, tS = P.nShort && dB >= ND && rB > 70;
    const st = tL ? "\nBNF 롱 대기 조건 충족 → MACD 양전환 기다림" : tS ? "\nBNF 숏 대기 조건 충족 → MACD 음전환 기다림" :
               dB <= -ND ? "\n이격 충족 · RSI가 30 아래로 오면 대기 시작" : dB >= ND ? "\n위로 이격 충족(+" + ND + "%)" : dB < 0 ? "\n롱 대기선(-" + ND + "%)까지 " + (ND + dB).toFixed(2) + "%" : "\n숏 대기선(+" + ND + "%)까지 " + (ND - dB).toFixed(2) + "%";
    const tx = tfN + "EMA25 대비 " + (dB >= 0 ? "+" : "") + dB.toFixed(2) + "% · RSI " + rB.toFixed(0) + st + (sameTf ? "" : "\n(지금 차트 EMA25 대비 " + (dCh >= 0 ? "+" : "") + dCh.toFixed(2) + "%)");
    const bc = tL ? col(PC.red, 15) : tS ? col(PC.maroon, 15) : Math.abs(dB) >= ND * 0.7 ? col(PC.orange, 15) : col(PC.gray, 35);
    R.cur = { x:last, yloc:"above", text:tx, style:"down", bg:bc, fg:"#fff", size:"small" };
  }

  // ---------- 요약 상자 ----------
  if (P.showSum && n > P.sumLen + 1) {
    const net = cvd[last] - cvd[last - P.sumLen]; let gross = 0; for (let k = 0; k < P.sumLen; k++) gross += Math.abs(dl[last - k]);
    const pct = gross > 0 ? Math.abs(net) / gross * 100 : 0, pc = c[last] - c[last - P.sumLen];
    const dP = Math.abs(pc) < atr[last] ? 0 : pc > 0 ? 1 : -1, dC = pct < 15 ? 0 : net > 0 ? 1 : -1;
    // '우세'는 누가 이겼냐가 아니라 누가 시장가로 먼저 들이밀었냐(공격). 받아내는 쪽은 지정가(수비)
    const s1 = "최근 " + P.sumLen + "봉 시장가 체결: " + (dC > 0 ? "매수가 더 많음" : dC < 0 ? "매도가 더 많음" : "비슷함") + " (차이 " + pct.toFixed(0) + "%)";
    const st = dP > 0 && dC > 0 ? "가격↑ + 시장가 매수 많음 → 건강한 상승" : dP < 0 && dC < 0 ? "가격↓ + 시장가 매도 많음 → 건강한 하락" :
               dP > 0 ? "가격↑인데 시장가 매수 약함 → 하락 주의" : dP < 0 ? "가격↓인데 시장가 매도 약함 → 반등 주의" :
               dC > 0 ? "시장가로 사는데 안 오름 → 위 지정가 매도가 받아냄 (흡수·저항)" : dC < 0 ? "시장가로 파는데 안 빠짐 → 아래 지정가 매수가 받아냄 (흡수·지지)" : "가격·체결 모두 제자리 → 관망";
    const sc = dP > 0 && dC > 0 ? PC.green : dP < 0 && dC < 0 ? PC.red : dP > 0 ? PC.red : dP < 0 ? PC.green : PC.gray;
    const T = smT[last], s0 = smName + ": " + (T > 0 ? "상승 ↑" : T < 0 ? "하락 ↓" : "판단 전") +
      (nan(smF[last]) ? "" : " · " + fmt(smF[last]) + (T > 0 ? " 아래 마감 시 하락 전환" : " 위 마감 시 상승 전환")) +
      (!nan(smBt[last]) ? " · 매물대 " + fmt(smBb[last]) + "~" + fmt(smBt[last]) : !nan(smRt[last]) ? " · 매물대 " + fmt(smRb[last]) + "~" + fmt(smRt[last]) : "");
    R.table = [
      P.smcOn ? { text:s0, bg:col(T > 0 ? PC.blue : T < 0 ? PC.red : PC.gray, 78) } : null,
      { text:s1, bg:col(dC > 0 ? "#e5b84b" : dC < 0 ? "#7cc7d9" : PC.gray, 65) },
      { text:st, bg:col(sc, 80) },
      P.showDv ? { text:dvLastI < 0 ? "최근 괴리: 없음" : "최근 괴리: " + (dvLast < 0 ? "↘ 매수힘 약함 " : "↗ 매도힘 약함 ") + (last - dvLastI) + "봉 전", bg:col(PC.gray, 85) } : null
    ].filter(Boolean);
  }
  R.smT = smT;
  return R;
}

// ====================================================================
// 래리 4시간 (영상 '래리 윌리엄스' 기본 + RVI 우위 + 1시간 ADX) — 차트·서버 봇 공용. BTC 4시간봉(B4) + 1시간봉(B1), 마감봉만 넣음
//  롱 (숏은 반대): ① Williams %R(14)이 최근 N봉 안에 −80을 위로 돌파했고 지금 −50 위  ② 종가 > 오늘 시가 + 0.5 × 전날 폭 (하루 = 한국 09시~09시)
//                 ③ 4시간 RVI(10)가 0 위 + 시그널 위 (롱 우위)  ④ 1시간 ADX(14) > 20
//  진입 = 다음 봉 시작 · 손절 = 진입 ∓ ATR(14)×sl · 익절 = 반대 신호 또는 4시간 이격(EMA25) 반대쪽 X% 신호 중 먼저
// ====================================================================
const LWDEF = { N:5, k:0.5, sl:2, X:10, adx:20 };
// 래리 ★: 래리 신호 중 ① 1시간 RSI14가 신호 쪽으로 65 이상(숏 35 이하) ② 최근 24시간 시장가 체결이 신호 쪽으로 2% 이상 쏠림
//  TK = 바이낸스 선물 4시간봉 Map(봉 시작 → [거래량, 시장가 매수량]) — 백테스트와 같은 자료 (OKX 체결과는 쏠림 값이 꽤 달라 섞지 않음)
const LWST = { rsi:65, tk:2 };
function lwStarCalc(B4, B1, TK) { const r = rsiA(B1.map(b => b.c), 14), m = new Map(); B1.forEach((b, i) => { if (i > 100) m.set(b.t + 3600e3, r[i]); });
  return B4.map(b => { let v = 0, d = 0, k = 0; for (; k < 6; k++) { const q = TK.get(b.t - k * 14400e3); if (!q || !(q[0] > 0)) break; v += q[0]; d += 2 * q[1] - q[0]; }
    const x = m.get(b.t + 14400e3), rsi = x == null || isNaN(x) ? null : x, tk = k === 6 ? d / v * 100 : null, ok = rsi != null && tk != null;
    return { rsi, tk, l:ok && rsi >= LWST.rsi && tk >= LWST.tk, s:ok && rsi <= 100 - LWST.rsi && tk <= -LWST.tk }; }); }
function lwRun(B4, B1, O) {
  O = Object.assign({}, LWDEF, O || {}); const n = B4.length, H4_ = 14400e3, D_ = 86400e3, H1_ = 3600e3, GA_ = 2 / 26, X = O.X / 100;
  const out = { raw:new Int8Array(n), all:new Int8Array(n), gs:new Int8Array(n), trades:[], cur:null, last:null, tgt:null, n }; if (n < 60) return out;
  const c = B4.map(b => b.c), h = B4.map(b => b.h), l = B4.map(b => b.l), z = v => isNaN(v) ? 0 : v;
  const sw = x => x.map((v, i) => i < 3 ? NaN : (x[i] + 2 * x[i - 1] + 2 * x[i - 2] + x[i - 3]) / 6);
  const atr = atrA(h, l, c, 14), e25 = emaA(c, 25), num = smaA(sw(B4.map(b => b.c - b.o)).map(z), 10), den = smaA(sw(B4.map(b => b.h - b.l)).map(z), 10);
  const rv = Array.from(num, (v, i) => den[i] > 0 ? v / den[i] : NaN), rs = sw(rv.map(z));
  const wr = c.map((v, i) => { if (i < 13) return NaN; let hh = -Infinity, ll = Infinity; for (let j = i - 13; j <= i; j++) { if (h[j] > hh) hh = h[j]; if (l[j] < ll) ll = l[j]; } return hh > ll ? -100 * (hh - v) / (hh - ll) : NaN; });
  // 1시간 ADX — 4시간봉이 닫히는 순간에 막 마감된 1시간봉 값
  const ax = new Map(); { const a = 1 / 14; let tr = 0, pd = 0, nd = 0, x = 0;
    for (let i = 1; i < B1.length; i++) { const b = B1[i], q = B1[i - 1], up = b.h - q.h, dn = q.l - b.l;
      tr = a * Math.max(b.h - b.l, Math.abs(b.h - q.c), Math.abs(b.l - q.c)) + (1 - a) * tr; pd = a * (up > dn && up > 0 ? up : 0) + (1 - a) * pd; nd = a * (dn > up && dn > 0 ? dn : 0) + (1 - a) * nd;
      const pi = tr ? 100 * pd / tr : 0, ni = tr ? 100 * nd / tr : 0; x = a * (pi + ni ? 100 * Math.abs(pi - ni) / (pi + ni) : 0) + (1 - a) * x; if (i > 60) ax.set(b.t + H1_, x); } }
  // 하루 묶음 (UTC 0시 = 한국 09시)
  const day = new Map(); for (const b of B4) { const d = Math.floor(b.t / D_), q = day.get(d); if (!q) day.set(d, { o:b.o, h:b.h, l:b.l, k:1, t:b.t }); else { q.h = Math.max(q.h, b.h); q.l = Math.min(q.l, b.l); q.k++; } }
  const lines = tm => { const d = Math.floor(tm / D_), q = day.get(d), p = day.get(d - 1); return q && p && q.t === d * D_ && p.k === 6 ? { up:q.o + O.k * (p.h - p.l), dn:q.o - O.k * (p.h - p.l), o:q.o } : null; };
  const chk = i => { let ru = false, rd = false; for (let j = Math.max(14, i - O.N + 1); j <= i; j++) { if (wr[j - 1] <= -80 && wr[j] > -80) ru = true; if (wr[j - 1] >= -20 && wr[j] < -20) rd = true; }
    const L = lines(B4[i].t), a = ax.get(B4[i].t + H4_); return { wr:wr[i], ru, rd, up:L && L.up, dn:L && L.dn, rvi:rv[i], sig:rs[i], adx:a == null ? null : a, atr:atr[i],
      l:[ru && wr[i] > -50, !!L && c[i] > L.up, rv[i] > 0 && rv[i] > rs[i], a > O.adx], s:[rd && wr[i] < -50, !!L && c[i] < L.dn, rv[i] < 0 && rv[i] < rs[i], a > O.adx] }; };
  const trig = (e, up) => up ? (1 + X) * (1 - GA_) * e / (1 - (1 + X) * GA_) : (1 - X) * (1 - GA_) * e / (1 - (1 - X) * GA_);      // 실시간 이격이 X%가 되는 가격
  const gap = i => c[i] / e25[i] - 1; let armed = true;
  const slowN = i => { let k = 0; for (let j = i; j >= Math.max(0, i - 39) && Math.abs(gap(j)) >= X / 2; j--) k++; return k > 8; };
  let P = null; const W0 = 40;
  const close = (x, i, why, tm) => { const T = out.trades[out.trades.length - 1]; T.x = x; T.xi = i; T.xt = tm; T.why = why; T.ret = P.side * (x / P.e - 1) * 100; P = null; };
  const open = (side, i) => { const e = c[i], sl = e - side * O.sl * atr[i]; P = { side, i:i + 1, si:i, t:B4[i].t + H4_, e, sl }; out.trades.push(Object.assign({ x:null, xi:null, xt:null, why:"", ret:null }, P)); };
  for (let i = 25; i < n; i++) { const b = B4[i], g0 = gap(i - 1), Tu = trig(e25[i - 1], true), Td = trig(e25[i - 1], false); let gs = 0;
    if (Math.abs(g0) < X / 2) armed = true;
    if (armed && Math.abs(g0) < X && (b.h >= Tu || b.l <= Td)) { gs = b.h >= Tu && b.l <= Td ? (Tu - b.o < b.o - Td ? -1 : 1) : b.h >= Tu ? -1 : 1; armed = false; if (slowN(i - 1)) gs = 0; out.gs[i] = gs; }   // gs −1 = 이격 숏 신호, +1 = 이격 롱 신호
    if (P) { const q = P.side;
      if (i > P.i && q * (b.o - P.sl) <= 0) close(b.o, i, "sl", b.t);
      else if (q > 0 ? b.l <= P.sl : b.h >= P.sl) close(P.sl, i, "sl", b.t);
      else if (gs === -q) { const T = q > 0 ? Math.max(Tu, b.o) : Math.min(Td, b.o); if (q * (T - P.e) > 0) close(T, i, "gap", b.t); } }
    if (i < W0) continue;
    const K = chk(i); let r = K.l.every(Boolean) ? 1 : K.s.every(Boolean) ? -1 : 0; out.all[i] = r; if (r && O.pick && !O.pick(i, r)) r = 0; out.raw[i] = r; if (i === n - 1) out.last = K;      // pick: ★ 신호만 (진입도, 반대 신호 청산도) · all = ★ 확인 전 래리 신호
    if (P && r === -P.side) close(c[i], i, "opp", b.t + H4_);
    if (!P && r) open(r, i); }
  if (P) out.cur = out.trades[out.trades.length - 1];
  { const g0 = gap(n - 1); if (Math.abs(g0) < X / 2) armed = true; const ok = armed && Math.abs(g0) < X && !slowN(n - 1);
    out.tgt = { ok, up:trig(e25[n - 1], true), dn:trig(e25[n - 1], false), e:e25[n - 1], gap:g0 * 100 }; }                                  // 지금 진행 중인 봉에서 이격 익절이 나오는 가격
  out.next = lines(B4[n - 1].t + H4_) || null; out.atr = atr[n - 1]; return out; }

// ---- 차트 기본 설정 (src/app.js DEF 그대로) ----
const DEF = {
  sym:"BTC", tf:"15m",
  pole:5, poleBars:16, minH:2, pivLen:3, maxAge:576,
  useDelta:true, showR:true, showA:true, showB:true, showF:true,
  padPct:0.41, tp3Mult:5, flip:true, tagGap:0.5,
  showDv:true, dvPiv:5, dvMax:60, showSum:true, sumLen:20,
  smcOn:true, smcTf:"", smcLen:5, smcVol:1.5, smcFilt:true, smcBg:true,
  lwOn:true, showN:true, nDev:3, nShort:true, nWin:30, showE25:true, showDvT:true, dvTf:"",
  mas:[{ on:true, t:"EMA", n:20, c:"#2962FF" }, { on:true, t:"EMA", n:60, c:"#089981" }, { on:true, t:"EMA", n:120, c:"#E91E63" }, { on:false, t:"SMA", n:200, c:"#795548" }, { on:false, t:"EMA", n:5, c:"#FF9800" }, { on:true, t:"VWMA", n:100, c:"#B8860B", w:2 }],
  showFb:true, fPiv:10, fRR:4, fSess:true, fDraw:true,
  absOn:true, absSec:60, absK:3, absLoc:true, absAuto:false, absFill:"auto", vpPoc:true, lgFull:false, axisL:true, sigDelay:7, absRR:2, absBuf:0.05, paneRsi:true, paneDelta:true,
  patOn:true, devBand:true, devCandle:true, devTag:true, dev_15s:0.4, dev_1m:0.8, dev_5m:1.7, dev_15m:3,
  sound:false, initBars:600, chgBase:"24h",
  alOn:true, alPat:true, alBnf:true, alFb:true, alLw:true, alAbs:false, alExit:false, alVol:70, alTone:"beep", alDur:"30", alVib:true, alWake:false
};
const VERSION = "2026-12-28 22:37";

const fs = require("fs"), path = require("path"), crypto = require("crypto"), readline = require("readline");
// 서버에 IPv6 길이 없으면 텔레그램(IPv6 주소도 있음) 연결이 멈춤 → 항상 IPv4 먼저
try { require("dns").setDefaultResultOrder("ipv4first"); require("net").setDefaultAutoSelectFamily(false); } catch (e) {}   // 주소 고르기(시도당 0.25초)는 먼 서버(텔레그램 유럽)에서 시간 초과 → 끔
const DIR = process.env.DANTABOT_DIR || __dirname, CFG_F = path.join(DIR, "config.json"), ST_F = path.join(DIR, "state.json");
const BASE = process.env.OKX_BASE || "https://www.okx.com", TG_BASE = process.env.TG_BASE || "https://api.telegram.org";
const INST = "BTC-USDT-SWAP", D7 = 7, NET = 0.0075, FT = 0.0005, FM = 0.0002, WIN = 30 * 60e3, K7 = 7 * 86400e3;
const G = (NET + FT + FM) / (1 - FM);                       // BNF 익절까지 가격 변동 ≈ 0.82%
const H4 = 4 * 3600e3, M15 = 15 * 60e3;
const NM = { bnf:"4시간 BNF", pat:"15분 패트릭 · BNF 반대", patx:"패트릭 (BNF 조건 없이)", fab:"파비오", lw:"래리 ★ 4시간", abs:"흡수 역추세" };
const SHORT = { bnf:"BNF", pat:"패트릭", patx:"패트릭(선택)", fab:"파비오", lw:"래리", abs:"흡수" };
// 신호 뒤 몇 봉 기다렸다 진입 (기본 7봉 = 백테스트 조건) · 선택 전략(패트릭 전체·파비오) 기본값 — 차트의 ↺ 는 이 값으로 돌아감
const DLYDEF = { bnf:7, pat:7 };
const XTF = { "5m":300e3, "15m":900e3, "1H":3600e3, "4H":14400e3 }, XLTF = { "5m":"1m", "15m":"1m", "1H":"5m", "4H":"1H" }, LTFMS = { "1m":60e3, "5m":300e3, "1H":3600e3 };
const XODEF = { patx:{ tf:"15m", dly:7, tp:"sig", rvi:"off", adx:false }, fab:{ tf:"15m", dly:7, tp:"sig", rvi:"off", adx:false } };   // rvi: 4H RVI 방향 필터 (off·sig·zero) · adx: 1H ADX 20 넘을 때만
const clampD = v => Math.max(0, Math.min(50, Math.round(+v || 0)));
// 🛑 안전장치: 연속 손절 n번(전체 또는 그 전략만) · 기준 잔고에서 loss% 잃으면 자동매매 멈춤
const GUARDDEF = { on:true, n:3, scope:"all", lossOn:true, loss:15, re:true, reH:2, reStep:1 };   // re: 멈춘 뒤 자동 재시작 · 처음 reH시간, 또 멈출 때마다 +reStep시간
const LEVT = {   // 백테스트 [앞 구간 %, 뒤 구간 %, 가장 나쁜 달 %, 등급] — 잔고 전부 증거금, 수수료·펀딩비 포함
  bnf:{ 1:[12, 9, -4, "ok"], 2:[24, 17, -8, "ok"], 3:[36, 26, -13, "추천"], 5:[60, 44, -21, "추천"], 7:[84, 51, -30, "주의"], 10:[103, 58, -50, "위험"], 15:[90, 66, -74, "위험"], 20:[49, 118, -38, "위험"] },
  pat:{ 1:[7, 6, -3, "ok"], 2:[15, 12, -6, "ok"], 3:[22, 18, -9, "추천"], 5:[36, 31, -14, "추천"], 7:[51, 43, -20, "주의"], 10:[72, 62, -29, "위험"], 15:[109, 92, -43, "위험"], 20:[145, 123, -57, "위험"] } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const EN = process.env.TERM === "linux" || process.env.DANTABOT_LANG === "en" || process.env.DANTABOT_LANG === "en_US", T = (ko, en) => EN ? en : ko;   // 서버 글자 콘솔은 한글이 안 보여서 영어로
const z2 = n => String(n).padStart(2, "0");
const kst = ms => { const d = new Date(ms + 9 * 36e5); return z2(d.getUTCMonth() + 1) + "/" + z2(d.getUTCDate()) + " " + z2(d.getUTCHours()) + ":" + z2(d.getUTCMinutes()); };
const px1 = x => (+x).toLocaleString("en-US", { minimumFractionDigits:1, maximumFractionDigits:1 });

// ---------- 설정·상태 ----------
const GTF = { "1m":60e3, "5m":300e3, "15m":900e3, "1H":3600e3, "4H":14400e3 };
const GDEF = { lev:5, size:20, maxPos:5, coins:"ETH SOL XRP DOGE BNB LTC LINK AAVE SUI NEAR UNI HYPE ZEC PEPE", flt:{ trend:true, btc:true, slow:true, anyTrend:false, rv:true },      // rv = RVI 우위와 같은 방향만 (켜고 끄기만 · 봉마다 보는 RVI는 GRVI로 고정)
  tf:{ "1m":{ on:false, X:3, add:0.75, tp:1.5, slm:"margin", slv:10 }, "5m":{ on:false, X:4, add:1, tp:2, slm:"margin", slv:10 },
       "15m":{ on:true, X:6, add:1.5, tp:3, slm:"margin", slv:10 }, "1H":{ on:false, X:8, add:2, tp:4, slm:"margin", slv:10 }, "4H":{ on:false, X:10, add:2.5, tp:5, slm:"margin", slv:10 } },
  cx:{} };
// ====================================================================
// ③-2 이격 역추세 3번 분할 (1차 조건·필터는 그대로, 들어간 뒤만 다름)
//   거리는 모두 '이격 기준 X의 몇 배' → 코인마다 이격 기준이 달라도 자동으로 맞춰짐
//   거래당 증거금을 1차 25% · 2차 35% · 3차 40% 로 나눔 (w) · 1차 시장가 → 2차·3차 지정가 · 손절 = 3번 다 들어갔을 때 평단에서 sl배 (처음부터 고정)
//   익절 = 들어간 횟수마다 다른 거리 · 절반을 먼저 익절하면 추가 진입 취소 · 전량 익절에 가까워지면 손절을 평단보다 살짝 이익인 자리로
//   값은 3년 백테스트(2024~26, 코인 14종, 1분봉)에서 고름
// ====================================================================
const SPDEF = { on:true, w:[25, 35, 40], wv:1, hf:50, h:50, be:80, bl:0.12, tf:{ "1m":{ a2:0.35, a3:1.5, sl:1.4, t1:0.5, t2:0.65, t3:0.6 }, "5m":{ a2:0.35, a3:1.5, sl:1.4, t1:0.5, t2:0.65, t3:0.6 }, "15m":{ a2:0.35, a3:2, sl:1.5, t1:0.5, t2:0.65, t3:0.3 }, "1H":{ a2:0.5, a3:0.75, sl:0.65, t1:1, t2:0.5, t3:0.3 }, "4H":{ a2:0.5, a3:0.75, sl:0.65, t1:1, t2:0.5, t3:0.3 } } };
const SPR = { a2:[0.05, 5], a3:[0.1, 10], sl:[0.05, 10], t1:[0.05, 5], t2:[0.05, 5], t3:[0.05, 5], hf:[0, 90], h:[10, 95], be:[0, 95], bl:[0.05, 2] }, SPNM = { a2:"2차", a3:"3차", sl:"손절", t1:"익절(1차만)", t2:"익절(2차까지)", t3:"익절(3차까지)", hf:"먼저 익절할 비율", h:"먼저 익절할 자리", be:"손절 올리는 자리", bl:"평단보다 이익" };
function spMerge(x) { x = x || {}; const o = Object.assign({}, SPDEF, x, { tf:{} }); for (const k of Object.keys(SPDEF.tf)) o.tf[k] = Object.assign({}, SPDEF.tf[k], (x.tf || {})[k]); if (!x.wv || !Array.isArray(o.w) || o.w.length !== 3 || !o.w.every(v => v > 0)) o.w = SPDEF.w.slice(); o.wv = 1; return o; }      // wv: 비중을 고를 수 있게 된 뒤 저장한 값인지 (그 전엔 같은 양이 저장돼 있었음)
GDEF.sp = SPDEF;      // cx: 코인별 설정 { ETH:{ "1m":{ X:1.5, add:0.5, tp:1, slm:"price", slv:2 } } } — 비운 항목은 봉별 값
const FDEF = { bnfCci:true, patRvi:"sig", patAdx:false, rviAlert:false };   // 신호 강도 필터 (백테스트: 4H CCI·RVI가 같은 방향일 때 승률↑)
// 래리 4시간 (영상 기본 + RVI 우위 + 1H ADX · BTC): sig = 신호 텔레그램, on.lw = 자동 진입(기본 꺼짐) · 20% × 5배 = 잔고의 1배 크기 (백테스트와 같은 크기)
const LWD = { sig:true, lev:5, size:20, N:5, sl:2, X:10 }, LWR = { lev:[1, 50], size:[1, 100], N:[1, 20], sl:[0.5, 6], X:[2, 50] };
// 흡수 역추세 자동 진입: sec 판정 봉 · K 민감도 · adx 횡보만(1시간 ADX adxv 이하) · gap 이격 % 이상만(0=안 봄) · step% 마다 n번 나눠 익절 · trail 손절 따라 올리기
const ABXDEF = { lev:5, size:10, coins:"BTC ETH SOL", sec:300, K:3, loc:true, adx:true, adxv:20, gap:0, slm:"pct", slv:1.5, step:0.3, n:3, trail:true, maxPos:2, maxDay:10 }, ABXR = { lev:[1, 50], size:[1, 100], K:[2, 50], adxv:[5, 60], gap:[0, 20], slv:[0.05, 20], step:[0.3, 10], n:[1, 5], maxPos:[1, 10], maxDay:[1, 200] };
const CDEF = { key:"", secret:"", pass:"", demo:true, mode:"alert", on:{ bnf:true, pat:true, gap:false, patx:false, fab:false, lw:false, abs:false }, lw:LWD, abx:ABXDEF, lev:{ bnf:3, pat:3, patx:3, fab:3 }, tg:{ token:"", chat:"" }, hb:9, dev:{}, gp:GDEF, flt:FDEF, dly:DLYDEF, xo:XODEF, guard:GUARDDEF };
// 이격 설정 허용 범위 — 벗어나면 저장하지 않고 이유를 알려 줌 (예전엔 말없이 무시해서 저장해도 예전 값으로 돌아갔음)
const GPR = { lev:[1, 50], size:[1, 100], maxPos:[1, 20], X:[0.05, 50], add:[0, 50], tp:[0.05, 50], slv:[0.05, 100] };
const GTFKO = { "1m":"1분", "5m":"5분", "15m":"15분", "1H":"1시간", "4H":"4시간" };
function gpCheck(g) { const bad = [], chk = (v, k, nm) => { if (v == null || v === "") return; const x = +v; if (!(x >= GPR[k][0] && x <= GPR[k][1])) bad.push(nm + " " + v + " (" + GPR[k][0] + "~" + GPR[k][1] + ")"); };
  chk(g.lev, "lev", "배율"); chk(g.size, "size", "거래당 증거금%"); chk(g.maxPos, "maxPos", "동시 최대");
  for (const k of Object.keys(GTF)) { const t = g.tf && g.tf[k]; if (!t) continue; const nm = GTFKO[k];
    chk(t.X, "X", nm + " 이격%"); chk(t.add, "add", nm + " 2차 +%"); chk(t.tp, "tp", nm + " 익절%"); chk(t.slv, "slv", nm + " 손절 값"); }
  if (g.cx && typeof g.cx === "object") for (const [c, m] of Object.entries(g.cx)) if (m && typeof m === "object") for (const [k, v0] of Object.entries(m)) if (GTF[k]) {
    const v = typeof v0 === "object" && v0 ? v0 : { X:v0 }, nm = c + " " + GTFKO[k]; chk(v.X, "X", nm + " 이격%"); chk(v.add, "add", nm + " 2차 +%"); chk(v.tp, "tp", nm + " 익절%"); chk(v.slv, "slv", nm + " 손절 값"); }
  if (g.sp && typeof g.sp === "object") bad.push(...spCheck(g.sp));
  return bad; }
function cxClean(x) { const o = {}; if (!x || typeof x !== "object") return o;      // 코인별 설정: 이름·봉·범위가 맞는 항목만 (예전 형식 숫자 = 이격%)
  for (const [c0, m] of Object.entries(x)) { const c = String(c0).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12); if (!c || !m || typeof m !== "object") continue;
    for (const [k, v0] of Object.entries(m)) { if (!GTF[k] || v0 == null || v0 === "") continue; const v = typeof v0 === "object" ? v0 : { X:v0 }, q = {};
      for (const f of ["X", "add", "tp", "slv"]) { const n = +v[f]; if (v[f] !== "" && v[f] != null && n >= GPR[f][0] && n <= GPR[f][1]) q[f] = n; }
      if (["margin", "price", "dev"].includes(v.slm)) q.slm = v.slm;
      if (Object.keys(q).length) (o[c] = o[c] || {})[k] = q; } }
  return o; }
const cxOf = (sym, tf) => { const v = ((C.gp.cx || {})[sym] || {})[tf]; return v == null ? null : typeof v === "object" ? v : { X:+v }; };
const gCf = (inst, tf) => { const cf = C.gp.tf[tf], o = cxOf(gSym(inst), tf); return o ? Object.assign({}, cf, o, { cx:true }) : cf; };   // 그 코인에 따로 정한 값(이격·2차·익절·손절)이 있으면 그걸로
const cxTxt = cx => Object.entries(cx || {}).map(([c, m]) => c + " " + Object.entries(m).map(([k, v]) => { v = typeof v === "object" ? v : { X:v };
  return k + "(" + [v.X != null ? "이격 " + v.X + "%" : "", v.add != null ? "2차 +" + v.add + "%" : "", v.tp != null ? "익절 " + v.tp + "%" : "", v.slv != null || v.slm ? "손절 " + ({ margin:"증거금 ", price:"가격 ", dev:"이격 " }[v.slm] || "") + (v.slv != null ? v.slv + "%" : "") : ""].filter(Boolean).join("·") + ")"; }).join(" ")).join(", ");
// 봉마다 보는 RVI (고정): 2년 백테스트(코인 7종)에서 거래당 손익이 가장 나았던 것
const GRVI = { "1m":"4H", "5m":"4H", "15m":"1H", "1H":"4H", "4H":"4H" };
function mergeGp(g) { g = g || {}; const o = Object.assign({}, GDEF, g, { tf:{}, flt:Object.assign({}, GDEF.flt, g.flt) });
  delete o.flt.rvm; delete o.flt.rvi;      // 예전 RVI 설정은 버리고 rv(기본 켬) 하나로
  for (const k of Object.keys(GTF)) { o.tf[k] = Object.assign({}, GDEF.tf[k], (g.tf || {})[k]); delete o.tf[k].rest; } o.cx = cxClean(g.cx); o.sp = spMerge(g.sp); return o; }
let C = loadCfg(), S = loadSt();
function loadCfg() { try { const c = JSON.parse(fs.readFileSync(CFG_F, "utf8")); return Object.assign({}, CDEF, c, { on:Object.assign({}, CDEF.on, c.on), lev:Object.assign({}, CDEF.lev, c.lev), tg:Object.assign({}, CDEF.tg, c.tg), dev:Object.assign({}, c.dev), gp:mergeGp(c.gp), flt:Object.assign({}, FDEF, c.flt), dly:Object.assign({}, DLYDEF, c.dly), guard:Object.assign({}, GUARDDEF, c.guard),
    lw:Object.assign({}, LWD, c.lw), abx:Object.assign({}, ABXDEF, c.abx), xo:{ patx:Object.assign({}, XODEF.patx, (c.xo || {}).patx), fab:Object.assign({}, XODEF.fab, (c.xo || {}).fab) } }); } catch (e) { return JSON.parse(JSON.stringify(CDEF)); } }
function saveCfg() { fs.writeFileSync(CFG_F, JSON.stringify(C, null, 1), { mode:0o600 }); try { fs.chmodSync(CFG_F, 0o600); } catch (e) {} }
function loadSt() { try { return Object.assign({ since:0, done:{}, pos:null, log:[], tgOff:0, hbDay:"", errAt:{}, gpos:{}, gsig:[], pend:{}, elog:[], lw:null }, JSON.parse(fs.readFileSync(ST_F, "utf8"))); } catch (e) { return { since:0, done:{}, pos:null, log:[], tgOff:0, hbDay:"", errAt:{}, gpos:{}, gsig:[], pend:{} }; } }
function saveSt() { const d = {}; Object.keys(S.done).sort((a, b) => +a.replace(/\D/g, "") - +b.replace(/\D/g, "")).slice(-200).forEach(k => d[k] = S.done[k]); S.done = d;
  if (S.log.length > 60) S.log.length = 60; if (S.gsig && S.gsig.length > 30) S.gsig.length = 30; if (S.elog && S.elog.length > 80) S.elog.length = 80; fs.writeFileSync(ST_F + ".tmp", JSON.stringify(S)); fs.renameSync(ST_F + ".tmp", ST_F); }
const lev = st => Math.max(1, Math.min(50, Math.round(+C.lev[st] || 3)));

// ---------- 기록·알림 ----------
function out(t) { console.log("[" + kst(Date.now()) + "] " + t); }
async function note(t, bad) { out((bad ? "⚠ " : "") + t); S.log.unshift({ at:Date.now(), t, bad:!!bad }); saveSt(); await tg((/^\S+ \[자동매매/.test(t) ? "" : bad ? "⚠️ " : "🤖 ") + t); }
// 텔레그램에서 직접 주문과 헷갈리지 않게: 자동매매 진입·익절·손절은 맨 앞에 꼬리표
const AUTOT = { in:"🚀 [자동매매 진입]", add:"➕ [자동매매 추가 진입]", tp:"💰 [자동매매 익절]", sl:"🩸 [자동매매 손절]", end:"⏹ [자동매매 종료]", set:"📌 [자동매매]" };
const autoEnd = pnl => pnl == null ? AUTOT.end : pnl > 0 ? AUTOT.tp : pnl < 0 ? AUTOT.sl : AUTOT.end;
async function tg(text, chat) { const id = chat || (C.tg && C.tg.chat); if (!C.tg || !C.tg.token || !id) return;
  try { await fetch(TG_BASE + "/bot" + C.tg.token + "/sendMessage", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ chat_id:id, text }) }); } catch (e) {} }
async function errOnce(k, t) { const now = Date.now(); if (now - (S.errAt[k] || 0) < 3600e3) { out("⚠ " + t); return; } S.errAt[k] = now; await note(t, 1); }

// ---------- OKX ----------
const OKXM = { "50111":"API 키가 틀렸어요", "50113":"서명이 맞지 않아요 (Secret 확인)", "50105":"Passphrase가 틀렸어요", "50102":"서버 시계가 맞지 않아요",
  "50110":"이 서버 IP가 API 키에 허용되지 않았어요 (OKX API 키 IP 설정 확인)", "50119":"API 키가 없어요", "50120":"API 키에 이 기능 권한이 없어요",
  "50101":"모의투자 키/실거래 키 설정이 맞지 않아요", "51008":"잔고(증거금)가 부족해요", "51000":"주문 값이 잘못됐어요",
  "50123":"API 키의 거래 코인 목록에 BTC·USDT가 없어요", "50124":"API 키의 거래 시장에 '무기한'이 체크되지 않았어요" };
const okxMsg = (code, msg) => (OKXM[code] || "OKX 오류") + " [" + code + (msg && !OKXM[code] ? " " + msg : "") + "]";
let tOff = 0;
async function pub(p) { for (let t = 0; ; t++) { try { const r = await fetch(BASE + p), j = await r.json();
      if (j.code === "0") return j.data; if ((j.code === "50011" || j.code === "50013") && t < 4) { await sleep(800); continue; } throw new Error("OKX " + j.code + " " + (j.msg || "")); }
    catch (e) { if (t >= 3 || /^OKX/.test(e.message)) throw e; await sleep(1000 * (t + 1)); } } }
async function syncTime() { try { const d = await pub("/api/v5/public/time"); tOff = +d[0].ts - Date.now(); } catch (e) {} }
async function priv(method, p, body) {
  if (!C.key || !C.secret || !C.pass) throw new Error("API 키가 설정되지 않았어요 (dantabot setup)");
  const ts = new Date(Date.now() + tOff).toISOString(), bs = body ? JSON.stringify(body) : "";
  const h = { "OK-ACCESS-KEY":C.key, "OK-ACCESS-SIGN":crypto.createHmac("sha256", C.secret).update(ts + method + p + bs).digest("base64"), "OK-ACCESS-TIMESTAMP":ts, "OK-ACCESS-PASSPHRASE":C.pass, "Content-Type":"application/json" };
  if (C.demo) h["x-simulated-trading"] = "1";
  let r; try { r = await fetch(BASE + p, { method, headers:h, body:bs || undefined }); } catch (e) { throw new Error("OKX에 연결 못 함 (" + e.message + ")"); }
  const j = await r.json();
  if (j.code !== "0") { const d = j.data && j.data[0]; throw new Error(okxMsg(j.code, (d && (d.sMsg || d.sCode)) || j.msg)); }
  if (j.data && j.data[0] && j.data[0].sCode && j.data[0].sCode !== "0") throw new Error(okxMsg(j.data[0].sCode, j.data[0].sMsg));
  return j.data; }
async function step(name, f) { try { return await f(); } catch (e) { throw new Error(name + " 단계에서 거절 — " + e.message); } }
let II = null;
async function inst() { if (II) return II; const d = (await pub("/api/v5/public/instruments?instType=SWAP&instId=" + INST))[0]; return II = { ct:+d.ctVal, lot:+d.lotSz, min:+d.minSz, tick:+d.tickSz }; }
const rTick = (x, t) => Math.round(x / t) * t, fTick = (x, t) => (+x).toFixed(Math.max(0, -Math.floor(Math.log10(t) + 1e-9)));
// 자동 진입 증거금 방식: 교차 (예전엔 격리) — 직접 추가한 수량과 한 포지션으로 합쳐지고, 배율을 올려 증거금을 풀어 물타기할 수 있게
const AMGN = "cross";
// 교차는 코인마다 배율이 하나라, 원하는 배율로 바꾸고 안 되면(걸린 주문 등) 지금 배율 그대로 씀 → 실제 쓴 배율을 돌려줌
async function crossLev(instId, want) {
  try { await priv("POST", "/api/v5/account/set-leverage", { instId, lever:String(want), mgnMode:"cross" }); return { lv:want, kept:false }; }
  catch (e) { try { const d = (await priv("GET", "/api/v5/account/leverage-info?instId=" + instId + "&mgnMode=cross"))[0]; const l = +(d && d.lever); if (l > 0) return { lv:l, kept:true, why:e.message }; } catch (e2) {}
    throw new Error("교차 배율 설정 실패 — " + e.message); } }
let ACC = null;
async function acct(force) { if (ACC && !force) return ACC; const c = (await priv("GET", "/api/v5/account/config"))[0]; return ACC = { posMode:c.posMode, acctLv:c.acctLv }; }
async function equity() { const b = await priv("GET", "/api/v5/account/balance?ccy=USDT"), d = b[0] && b[0].details && b[0].details.find(x => x.ccy === "USDT"); return d ? +(d.eq || 0) : 0; }   // Trading USDT 총자산 (미실현 손익 포함)
async function avail() { const b = await priv("GET", "/api/v5/account/balance?ccy=USDT"), d = b[0] && b[0].details && b[0].details.find(x => x.ccy === "USDT"); return d ? +(d.availEq || d.availBal || 0) : 0; }
async function capSz(lg, lv, px, sz, ii, md) {
  try { const d = (await priv("GET", "/api/v5/account/max-size?instId=" + INST + "&tdMode=" + (md || AMGN) + "&leverage=" + lv))[0];
    const mx = d ? +(lg ? d.maxBuy : d.maxSell) : 0; if (mx > 0 && mx < sz) return +(Math.floor(mx * 0.995 / ii.lot + 1e-9) * ii.lot).toFixed(6); } catch (e) {}
  return sz; }

// ---------- 봉·신호 (차트와 같은 calc) ----------
const rowBar = r => ({ t:+r[0], o:+r[1], h:+r[2], l:+r[3], c:+r[4], v:+r[6], done:r[8] === "1" });
async function candles(bar, n) { const all = new Map(); let d = await pub("/api/v5/market/candles?instId=" + INST + "&bar=" + bar + "&limit=300"); d.forEach(r => all.set(+r[0], rowBar(r)));
  let after = d.length ? d[d.length - 1][0] : null;
  while (all.size < n && after) { d = await pub("/api/v5/market/history-candles?instId=" + INST + "&bar=" + bar + "&limit=100&after=" + after); if (!d.length) break;
    d.forEach(r => all.set(+r[0], rowBar(r))); after = d[d.length - 1][0]; await sleep(150); }
  return [...all.values()].filter(b => b.done).sort((a, b) => a.t - b.t); }
const W = { b4:[], at4:0, b15:[], at15:0, sig:[], psig:[], bnfAll:[], chk:0, xsig:{ patx:[], fab:[] }, re:false };
const dl = B => B.forEach(b => { b.dl = (b.c >= b.o ? 1 : -1) * b.v * 0.3; b.done = true; });
const PP = tf => Object.assign({}, DEF, { sym:"BTC", tf, nDev:DEF.nDev, nDevLab:DEF.nDev, dp:1 });
function waitBad(B, i, j, lg, sl, tp0) { const last = Math.min(j, B.length - 1);
  for (let k = i + 1; k <= last; k++) { const b = B[k]; if (lg ? b.l <= sl : b.h >= sl) return "기다리는 동안 손절가에 닿아서 버림"; if (tp0 > 0 && (lg ? b.h >= tp0 : b.l <= tp0)) return "기다리는 동안 원래 익절가에 닿아서 버림"; }
  return null; }
function sigBnf() { const B = W.b4, n = B.length; if (n < 100) return [];
  const R = calc(B, n, PP("4H"), { smc:null, dvb:null }, H4), o = []; W.bnfAll = [];
  for (const e of R.events) { if (e.kind !== "BNF" || !e.side || !e.d || !(e.d.sl > 0)) continue;
    const D = clampD(C.dly.bnf), lg = e.side > 0, sl = +e.d.sl, tp0 = +e.d.tp || 0, j = e.i + D, tSig = B[e.i].t, due = tSig + (D + 1) * H4;
    W.bnfAll.push({ t:tSig + H4, side:e.side }); if (due < Date.now() - 10 * 86400e3) continue;
    o.push({ st:"bnf", id:String(tSig), lg, sl, tp0, tSig, due, ready:j <= n - 1, close:j <= n - 1 ? B[j].c : null, bad:waitBad(B, e.i, j, lg, sl, tp0) }); }
  return o.reverse(); }
function bnfDir(t) { let b = null; for (const x of W.bnfAll) if (x.t <= t) b = x; return b && t - b.t <= K7 ? b : null; }
function sigPat() { const B = W.b15, n = B.length; if (n < 800) return [];
  const R = calc(B, n, PP("15m"), { smc:null, dvb:null }, M15), o = [];
  for (const e of R.events) { if (e.kind !== "패트릭" || !e.side || !e.d || !(e.d.sl > 0)) continue;
    const D = clampD(C.dly.pat), tSig = B[e.i].t, due = tSig + (D + 1) * M15; if (due < Date.now() - 2 * 86400e3) continue;
    const lg = e.side > 0, sl = +e.d.sl, tp0 = +e.d.tp || 0, j = e.i + D, ready = j <= n - 1, close = ready ? B[j].c : null;
    let bad = waitBad(B, e.i, j, lg, sl, tp0), tp = null;
    const bn = bnfDir(ready ? due : Date.now());
    if (!bad && ready && (lg ? close <= sl : close >= sl)) bad = "이미 손절가를 넘음";
    if (ready) { const rk = Math.abs(close - sl); tp = tp0 > 0 && (lg ? tp0 > close : tp0 < close) ? tp0 : close + e.side * 2 * rk; }
    const skip = !bn ? "최근 7일 BNF 신호 없음 → 안 함" : bn.side === e.side ? "BNF와 같은 방향 → 안 함" : null;
    o.push({ st:"pat", id:"P" + tSig, lg, sl, tp0, tp, tSig, due, ready, close, bad, skip }); }
  return o.reverse(); }
async function load4() { const B = await candles("4H", 600); dl(B); W.b4 = B; W.at4 = Date.now(); W.sig = sigBnf(); }
async function loadBars(force) { const now = Date.now();
  const lc4 = W.b4.length ? W.b4[W.b4.length - 1].t + H4 : 0;
  if (W.re) { force = true; W.re = false; }                 // 대기 봉 수를 바꿈 → 다시 계산
  if (force || !W.b4.length || now >= lc4 + H4 + 15e3 || now - W.at4 > 20 * 60e3) await load4();
  if (C.on.pat) { const lc = W.b15.length ? W.b15[W.b15.length - 1].t + M15 : 0;
    if (force || !W.b15.length || now >= lc + M15 + 10e3 || now - W.at15 > 5 * 60e3) {
      if (W.b15.length < 1000 || now - W.at15 > 6 * 36e5) W.b15 = await candles("15m", 1500);
      else { const m = new Map(W.b15.map(b => [b.t, b])); (await pub("/api/v5/market/candles?instId=" + INST + "&bar=15m&limit=100")).map(rowBar).filter(b => b.done).forEach(b => m.set(b.t, b));
        W.b15 = [...m.values()].sort((a, b) => a.t - b.t).slice(-1500); }
      dl(W.b15); W.at15 = now; W.psig = sigPat(); } } }
// ---------- 선택 전략: 패트릭(BNF 조건 없이) · 파비오 — 차트에 뜨는 조건 그대로 ----------
//  차트 설정(PC·휴대폰 연동으로 서버에 저장된 값)으로 계산 · 델타는 차트처럼 하위 봉(15분 → 1분 등) 방향으로 추정
//  신호 뒤 N봉 기다렸다 시장가 진입 · 손절 = 신호 손절가(항상) · 익절 = 신호 목표가 또는 안 걸기(직접 정리)
const XB = {}; let UPF = { at:-1, p:{} };
function userP() { try { const PF = path.join(DIR, "prefs.json"), m = fs.statSync(PF).mtimeMs;
    if (m !== UPF.at) { const j = JSON.parse(fs.readFileSync(PF, "utf8")); UPF = { at:m, p:j.okxchart_P ? JSON.parse(j.okxchart_P.v) : {} }; } } catch (e) {} return UPF.p || {}; }
function XP(tf) { const o = Object.assign({}, DEF, userP(), { sym:"BTC", tf, dp:1, patOn:true, showFb:true, sigDelay:0 }); o.nDev = o.nDevLab = DEF.nDev; return o; }
async function ltfFill(tf) {          // 하위 봉 방향으로 델타 (양봉 거래량 − 음봉 거래량) — 차트 estDelta와 같은 방식
  const X = XB[tf], B = X.bars, lt = XLTF[tf], lms = LTFMS[lt], ms = XTF[tf]; if (!B.length) return;
  const t0 = B[0].t, t1 = B[B.length - 1].t + ms, from = X.lmax ? Math.max(t0, X.lmax - 3 * lms) : t0;
  for (const k of X.lt.keys()) if (k < t0) X.lt.delete(k);
  for (let a = t1 + lms; a > from; a -= 100 * lms) { const d = await pub("/api/v5/market/history-candles?instId=" + INST + "&bar=" + lt + "&limit=100&after=" + a);
    for (const r of d) { const t = +r[0]; if (t < t0) continue; const o = +r[1], c = +r[4], v = +r[6]; X.lt.set(t, c > o ? v : c < o ? -v : 0); if (r[8] === "1" && t > X.lmax) X.lmax = t; }
    await sleep(120); }
  for (const b of B) { let sm = 0, k = 0; for (let t = b.t; t < b.t + ms; t += lms) { const x = X.lt.get(t); if (x != null) { sm += x; k++; } }
    b.dl = k ? sm : b.c > b.o ? b.v : b.c < b.o ? -b.v : 0; b.done = true; } }
async function candlesTf(bar, n) { return candles(bar, n); }
async function xLoad(tf) {
  const X = XB[tf] = XB[tf] || { bars:[], at:0, full:0, lt:new Map(), lmax:0, smc:null }, ms = XTF[tf], now = Date.now();
  const lc = X.bars.length ? X.bars[X.bars.length - 1].t + ms : 0;
  if (X.bars.length && now < lc + ms + 8e3 && now - X.at < 10 * 60e3) return false;              // 다음 봉이 아직 안 닫힘
  if (X.bars.length < 550 || now - X.full > 6 * 36e5) { X.bars = await candlesTf(tf, 600); X.full = now; }
  else { const m = new Map(X.bars.map(b => [b.t, b])); (await pub("/api/v5/market/candles?instId=" + INST + "&bar=" + tf + "&limit=100")).map(rowBar).filter(b => b.done).forEach(b => { if (!m.has(b.t)) m.set(b.t, b); });
    X.bars = [...m.values()].sort((a, b) => a.t - b.t).slice(-600); }
  await ltfFill(tf);
  const P2 = XP(tf);                                                    // SMC 구조 기준 봉을 상위 봉으로 골랐으면 그 봉도
  if (P2.smcOn && P2.smcFilt && P2.smcTf && XTF[P2.smcTf] > ms) { try { const hb = await candles(P2.smcTf, 400); hb.forEach(b => { b.dl = b.c > b.o ? b.v : b.c < b.o ? -b.v : 0; b.done = true; }); X.smc = { bars:hb, tfMs:XTF[P2.smcTf], lastOpen:false }; } catch (e) {} }
  else X.smc = null;
  X.at = now; return true; }
function xSigOf(tf) {
  const X = XB[tf], B = X && X.bars, n = B ? B.length : 0, o = { patx:[], fab:[] }; if (n < 300) return o;
  const ms = XTF[tf], P2 = XP(tf), R = calc(B, n, P2, { smc:X.smc, dvb:null }, ms);
  for (const e of R.events) { const st = e.kind === "패트릭" ? "patx" : e.kind === "파비오" ? "fab" : null; if (!st || C.xo[st].tf !== tf || !e.side || !e.d || !(e.d.sl > 0)) continue;
    const D = clampD(C.xo[st].dly), lg = e.side > 0, sl = +e.d.sl, tp0 = +e.d.tp || 0, tSig = B[e.i].t, due = tSig + (D + 1) * ms; if (due < Date.now() - 2 * 86400e3) continue;
    const j = e.i + D, ready = j <= n - 1, close = ready ? B[j].c : null; let bad = D ? waitBad(B, e.i, j, lg, sl, tp0) : null, tp = null;
    if (!bad && ready && (lg ? close <= sl : close >= sl)) bad = "이미 손절가를 넘음";
    if (ready) { const rk = Math.abs(close - sl); tp = st === "fab" ? (D ? close + e.side * (+P2.fRR || 2) * rk : tp0) : (tp0 > 0 && (lg ? tp0 > close : tp0 < close) ? tp0 : close + e.side * 2 * rk); }
    const m = st === "patx" ? /패트릭 (매수|매도|롱|숏) ([RABF])/.exec(e.text) : /파비오 (매수|매도|롱|숏) ([ABC])/.exec(e.text);
    o[st].push({ st, id:"X" + st + tSig, lg, sl, tp0, tp, tSig, due, ready, close, bad, tf, ms, tag:m ? m[2] : "" }); }
  o.patx.reverse(); o.fab.reverse(); return o; }
let XBUSY = false;
async function xTick() { if (XBUSY) return; XBUSY = true;
  try { const tfs = [...new Set(["patx", "fab"].filter(st => C.on[st]).map(st => C.xo[st].tf))].filter(tf => XTF[tf]);
    if (!tfs.length) { W.xsig = { patx:[], fab:[] }; return; }
    const o = { patx:[], fab:[] };
    for (const tf of tfs) { await xLoad(tf); const r = xSigOf(tf); o.patx.push(...r.patx); o.fab.push(...r.fab); }
    W.xsig = o; W.xat = Date.now(); }
  catch (e) { await errOnce("x" + e.message.slice(0, 30), "패트릭·파비오 신호 계산 오류 — " + e.message); }
  finally { XBUSY = false; } }
const TFKO = { "5m":"5분", "15m":"15분", "1H":"1시간", "4H":"4시간" };
const winOf = s => s.ms ? Math.min(WIN, Math.max(2 * s.ms, 3 * 60e3)) : WIN;          // 늦어도 이 안에만 진입 (5분봉 = 10분)
const sName = s => ({ bnf:"BNF ", pat:"패트릭 ", patx:"패트릭" + (s.tag ? " " + s.tag : "") + " ", fab:"파비오" + (s.tag ? " " + s.tag : "") + " " }[s.st] || "") + (s.lg ? "롱" : "숏") +
  " (" + (s.tf ? TFKO[s.tf] + " · " : "") + kst(s.tSig + (s.ms || (s.st === "pat" ? M15 : H4))) + " 신호)";

// ---------- 오실레이터: RVI(10)·시그널, CCI(20), ADX(14) — 마감봉 기준 · 신호 강도 판정 ----------
const swmaA = x => x.map((v, i) => i < 3 ? NaN : (x[i] + 2 * x[i - 1] + 2 * x[i - 2] + x[i - 3]) / 6);
function rviA(B, n = 10) { const z = v => isNaN(v) ? 0 : v, num = swmaA(B.map(b => b.c - b.o)).map(z), den = swmaA(B.map(b => b.h - b.l)).map(z);
  const sn = smaA(num, n), sd = smaA(den, n), r = Array.from(sn, (v, i) => sd[i] > 0 ? v / sd[i] : NaN); return { r, s:swmaA(r.map(z)) }; }
function cciA(B, n = 20) { const tp = B.map(b => (b.h + b.l + b.c) / 3), m = smaA(tp, n);
  return tp.map((v, i) => { if (i < n - 1) return NaN; let md = 0; for (let j = i - n + 1; j <= i; j++) md += Math.abs(tp[j] - m[i]); md /= n; return md > 0 ? (v - m[i]) / (0.015 * md) : 0; }); }
function adxA(B, n = 14) { const a = 1 / n; let tr = 0, pd = 0, nd = 0, ax = 0; const o = [0];
  for (let i = 1; i < B.length; i++) { const b = B[i], q = B[i - 1], up = b.h - q.h, dn = q.l - b.l;
    tr = a * Math.max(b.h - b.l, Math.abs(b.h - q.c), Math.abs(b.l - q.c)) + (1 - a) * tr; pd = a * (up > dn && up > 0 ? up : 0) + (1 - a) * pd; nd = a * (dn > up && dn > 0 ? dn : 0) + (1 - a) * nd;
    const pi = tr ? 100 * pd / tr : 0, ni = tr ? 100 * nd / tr : 0; ax = a * (pi + ni ? 100 * Math.abs(pi - ni) / (pi + ni) : 0) + (1 - a) * ax; o.push(ax); } return o; }
function oscOf(B) { const n = B.length; if (n < 40) return null; const R = rviA(B), cc = cciA(B), k = n - 1;
  return { t:B[k].t, rvi:R.r[k], sig:R.s[k], prvi:R.r[k - 1], psig:R.s[k - 1], cci:cc[k] }; }
const OSC = { b1:[], at1:0 };
async function oscBtc() { const o = oscOf(W.b4); if (!o) return null;
  if (Date.now() - OSC.at1 > 10 * 60e3) { try { OSC.b1 = await candles("1H", 300); OSC.at1 = Date.now(); } catch (e) {} }
  if (OSC.b1.length > 50) { const a = adxA(OSC.b1); o.adx1 = a[a.length - 1]; } return o; }
const f2 = v => (v >= 0 ? "+" : "") + (+v).toFixed(2);
function oscTxt(o) { if (!o) return "계산 중"; return "RVI " + f2(o.rvi) + (o.rvi > o.sig ? " > " : " < ") + "시그널 " + f2(o.sig) + " · CCI " + (o.cci >= 0 ? "+" : "") + o.cci.toFixed(0) + (o.adx1 != null ? " · 1H ADX " + o.adx1.toFixed(0) : ""); }
const oscDir = o => !o ? 0 : (o.rvi > 0 && o.rvi > o.sig) ? 1 : (o.rvi < 0 && o.rvi < o.sig) ? -1 : o.rvi > o.sig ? 0.5 : -0.5;
function sigStrength(st, lg, o) {        // 켜 둔 필터로 신호 강도 판정 → { ok, txt }
  const F = C.flt || FDEF, sg = lg ? 1 : -1, good = [], bad = []; if (!o) return { ok:true, txt:"" };
  if (st === "bnf" && F.bnfCci) (sg * o.cci > 0 ? good : bad).push("4H CCI " + (o.cci >= 0 ? "+" : "") + o.cci.toFixed(0));
  if (st === "pat" && F.patRvi !== "off") { const v = F.patRvi === "zero" ? o.rvi : o.rvi - o.sig; (sg * v > 0 ? good : bad).push("4H RVI " + (F.patRvi === "zero" ? (o.rvi >= 0 ? "0 위" : "0 아래") : (o.rvi > o.sig ? "시그널 위" : "시그널 아래"))); }
  if (st === "pat" && F.patAdx && o.adx1 != null) (o.adx1 > 20 ? good : bad).push("1H ADX " + o.adx1.toFixed(0));
  if ((st === "patx" || st === "fab") && C.xo && C.xo[st]) { const X = C.xo[st];          // 선택 전략: 카드에서 고른 필터
    if (X.rvi === "sig" || X.rvi === "zero") { const v = X.rvi === "zero" ? o.rvi : o.rvi - o.sig; (sg * v > 0 ? good : bad).push("4H RVI " + (X.rvi === "zero" ? (o.rvi >= 0 ? "0 위" : "0 아래") : (o.rvi > o.sig ? "시그널 위" : "시그널 아래"))); }
    if (X.adx && o.adx1 != null) (o.adx1 > 20 ? good : bad).push("1H ADX " + o.adx1.toFixed(0) + (o.adx1 > 20 ? " 추세" : " 횡보")); }
  return { ok:!bad.length, txt:bad.length ? "약함 — " + bad.join(" · ") : good.length ? "강함 — " + good.join(" · ") : "" }; }
const sigHead = (lg, ss) => (lg ? "🟢 롱 신호" : "🔴 숏 신호") + (ss && ss.txt ? " (" + ss.txt + ")" : "");
async function rviAlert() {              // 4시간 RVI 골든·데드크로스 · 0선 돌파 → 텔레그램
  if (!(C.flt || FDEF).rviAlert || !W.osc) return; const o = W.osc; if (S.rviT === o.t) return;
  const gc = o.prvi <= o.psig && o.rvi > o.sig, dc = o.prvi >= o.psig && o.rvi < o.sig, up0 = o.prvi <= 0 && o.rvi > 0, dn0 = o.prvi >= 0 && o.rvi < 0;
  if (!S.rviT) { S.rviT = o.t; saveSt(); return; }            // 처음 켤 때는 지난 교차 안 알림
  S.rviT = o.t; saveSt(); if (!(gc || dc || up0 || dn0)) return;
  const L = []; if (gc) L.push("골든크로스 (RVI가 시그널 위로)"); if (dc) L.push("데드크로스 (RVI가 시그널 아래로)"); if (up0) L.push("0선 위로"); if (dn0) L.push("0선 아래로");
  const d = oscDir(o); await tg((d > 0 ? "📈" : "📉") + " BTC 4시간 RVI " + L.join(" · ") + " → " + (d >= 1 ? "🟢 롱 우위 (강함)" : d > 0 ? "🟢 롱 쪽 (약함)" : d <= -1 ? "🔴 숏 우위 (강함)" : "🔴 숏 쪽 (약함)") + "\n" + oscTxt(o)); }

// ---------- 진입 ----------
async function enter(s, how) {           // how === "go": 확인 후 진입에서 사용자가 [진입]을 누름
  if (s.st === "lw") return lwEnter(s, how);
  const nm = sName(s), sg = s.lg ? 1 : -1, lv = lev(s.st), tpOf = base => s.st === "bnf" ? base * (1 + sg * G) : s.tp;
  const noTp = (s.st === "patx" || s.st === "fab") && C.xo[s.st].tp === "none", tpT = noTp ? "안 걸기 (직접 정리)" : px1(tpOf(s.close));
  let o = null; try { o = await oscBtc(); W.osc = o || W.osc; } catch (e) {}
  const ss = sigStrength(s.st, s.lg, o), hd = sigHead(s.lg, ss);
  if (!ss.ok && how !== "go") { S.done[s.id] = "weak"; return note(hd + " · " + nm + " → 약한 신호라 건너뜀 (필터는 차트 🤖 칸에서 끄고 켤 수 있어요)"); }
  if (C.mode === "confirm" && how !== "go") { S.done[s.id] = "asked"; saveSt();
    return ask("bt", s, hd + "\n" + nm + " — 진입가 약 " + px1(s.close) + " · 손절 " + px1(s.sl) + " · 익절 " + tpT + " · " + lv + "배 교차", Math.max(5 * 60e3, s.due + winOf(s) - Date.now())); }
  if (C.mode === "alert" && how !== "go") { S.done[s.id] = "alerted"; return note(hd + " · " + nm + " 진입 시점 (알림만) — 진입가 약 " + px1(s.close) + " · 손절 " + px1(s.sl) + " · 익절 " + tpT + " · 설정 배율 " + lv + "배"); }
  const skip = (why, bad) => { S.done[s.id] = "skip"; return note(hd + " · " + nm + " 건너뜀 — " + why, bad); };
  S.done[s.id] = "sending"; saveSt();
  try {
    const ii = await inst(), A = await acct(), lsm = A.posMode === "long_short_mode";
    if (A.acctLv === "1") return skip("현물 전용 계정 모드라 선물 주문이 안 돼요", 1);
    // 들어갈 수 있는지 먼저 다 확인 — 안 되면 반대 포지션 정리·배율 변경은 아무것도 안 함
    const fl0 = await flipOpp(INST, s.lg, nm, 1); if (fl0 === "same") return skip("같은 방향 BTC 포지션이 이미 있어요 (겹치지 않게)");
    if (fl0 === "lw") return skip("래리 4시간 포지션(반대 방향)을 들고 있어요 (단방향 모드라 같이 못 들어감)");
    const px = +((await pub("/api/v5/market/ticker?instId=" + INST))[0] || {}).last; if (!(px > 0)) throw new Error("현재가를 못 받았어요");
    if (s.lg ? px <= s.sl : px >= s.sl) return skip("지금 가격이 이미 손절가를 넘었어요");
    if (s.st !== "bnf" && !noTp && s.tp && (s.lg ? px >= s.tp : px <= s.tp)) return skip("지금 가격이 이미 익절가를 넘었어요");
    const sd = Math.abs(px - s.sl) / px, ld = 1 / lv - 0.005;
    if (sd >= ld * 0.9) return skip(lv + "배에서는 강제청산(" + (ld * 100).toFixed(1) + "% 거리)이 손절(" + (sd * 100).toFixed(1) + "%)과 너무 가까워요 — 배율을 낮추면 이런 신호도 들어가요");
    const szOf = (av, L) => { const mg = Math.floor(av / (1 + L * 0.0015) * 100) / 100; return { mg, sz:+(Math.floor(mg * L / (px * ii.ct) / ii.lot + 1e-9) * ii.lot).toFixed(6) }; };
    { const Z0 = szOf(await avail() + (fl0 === "opp" ? FLIPIM : 0), lv); if (!(Z0.sz >= ii.min)) return skip("Trading 잔고가 부족해요 (쓸 수 있는 증거금 " + Z0.mg + " USDT)", 1); }
    const fl = await flipOpp(INST, s.lg, nm);              // 반대 방향 포지션은 시장가로 정리, 같은 방향이면 건너뜀
    if (fl === "same") return skip("같은 방향 BTC 포지션이 이미 있어요 (겹치지 않게)");
    const LV = await crossLev(INST, lv), lvx = LV.lv;                 // 교차 배율 (바꾸지 못하면 지금 배율) · 크기는 설정 배율을 넘지 않게
    const { mg, sz:sz0 } = szOf(await avail(), Math.min(lv, lvx)); let sz = sz0;
    if (!(sz >= ii.min)) return skip("Trading 잔고가 부족해요 (쓸 수 있는 증거금 " + mg + " USDT)", 1);
    sz = await capSz(s.lg, lvx, px, sz, ii);
    const f = x => fTick(rTick(x, ii.tick), ii.tick), cid = ({ pat:"dsP", patx:"dsX", fab:"dsF" }[s.st] || "dsA") + Math.floor(s.tSig / 1000);
    const body = { instId:INST, tdMode:AMGN, side:s.lg ? "buy" : "sell", ordType:"market", sz:String(sz), clOrdId:cid, attachAlgoOrds:[{ slTriggerPx:f(s.sl), slOrdPx:"-1", slTriggerPxType:"last" }] };
    if (lsm) body.posSide = s.lg ? "long" : "short";
    const d = await step("주문", () => priv("POST", "/api/v5/trade/order", body));
    S.done[s.id] = "sent";
    elogAdd({ cid, at:Date.now(), inst:INST.split("-")[0], st:s.st, tf:s.tf || (s.st === "bnf" ? "4H" : "15m"), side:s.lg ? "long" : "short", px,
      why:nm + " · " + (ss && ss.ok === false ? "약한 신호(직접 진입) · " : "") + "손절 " + f(s.sl) + (s.st !== "bnf" && !noTp && s.tp ? " · 익절 " + f(s.tp) : s.st === "bnf" ? " · 익절 평단 기준" : "") + " · " + lvx + "배 교차" });
    S.pos = { st:s.st, id:s.id, lg:s.lg, sl:+f(s.sl), sz, lev:lvx, mgn:AMGN, at:Date.now(), ordId:d[0] && d[0].ordId, px, tpFix:s.st !== "bnf" && !noTp && s.tp ? +f(s.tp) : null, tp:null, tpId:noTp ? "manual" : null, noTp, tries:0 };
    await note(AUTOT.in + " " + (s.lg ? "🟢 롱" : "🔴 숏") + " " + INST.split("-")[0] + "\n" + hd + "\n" + nm + " → " + lvx + "배 교차 " + (s.lg ? "롱" : "숏") + " " + sz + "계약 시장가 진입 (증거금 약 " + mg.toFixed(2) + " USDT" + (LV.kept ? " · 교차 배율을 " + lv + "배로 못 바꿔서 지금 " + lvx + "배 그대로" : "") + ") · 손절 " + f(s.sl) + (s.st === "bnf" ? "" : noTp ? " · 익절은 안 걸어요 (직접 정리)" : " · 익절 " + f(s.tp)) + (C.demo ? " · 모의투자" : ""));
  } catch (e) { S.done[s.id] = "fail"; await note(nm + " 주문 실패 — " + e.message, 1); }
  finally { saveSt(); } }

// 자동 진입 근거 기록: 차트 '최근 체결'에서 주문 번호(clOrdId)로 찾아 "어떤 신호로 들어갔는지" 보여 줌
const elogAdd = e => { (S.elog = S.elog || []).unshift(e); if (S.elog.length > 80) S.elog.length = 80; };
// ---------- 🛑 안전장치 ----------
function guardReset() { S.guard = Object.assign(S.guard || {}, { streak:0, sst:{}, base:null, baseAt:0, tin:0, tinAt:0, tripped:null }); saveSt(); }   // 모드를 다시 켜면 처음부터
// ⏰ 멈춘 뒤 자동 재시작: 처음 2시간 → 또 멈추면 3시간 → 4시간 … (설정: reH · reStep)
//  마지막으로 멈춘 뒤 24시간 안에 또 멈추면 한 시간씩 늘고, 24시간 넘게 안 멈추면 다시 처음부터 · 직접 모드를 바꾸면 예약 취소
const MODEKO = { off:"꺼짐", alert:"알림만", confirm:"확인 후 진입", live:"자동 주문" };
function guardResumeSet(key) { const G2 = C.guard || GUARDDEF, g = S.guard = S.guard || {}; if (!G2.re) return "\n다시 켜려면 차트 🤖 칸에서 모드를 고르거나 텔레그램 /자동 · /확인";
  const R = g.re = g.re || {}, pv = R[key], now = Date.now(), cnt = pv && now - (pv.trip || 0) < 864e5 ? (pv.cnt || 0) + 1 : 1;
  const h = Math.max(0.5, +G2.reH || 2) + (cnt - 1) * Math.max(0, +G2.reStep || 0), at = now + h * 36e5; R[key] = { at, cnt, trip:now, h }; saveSt();
  return "\n⏰ " + h + "시간 뒤 " + kst(at) + "에 자동으로 다시 켜요 (" + cnt + "번째 멈춤 · 또 멈추면 " + (h + Math.max(0, +G2.reStep || 0)) + "시간)\n그 전에 켜려면 차트 🤖 칸에서 모드를 고르거나 /자동 · /확인, 계속 꺼 두려면 /끔"; }
function guardResumeCancel() { const g = S.guard; if (g && g.re) { delete g.re; saveSt(); } }      // 직접 모드를 바꾸면 예약·횟수 지움
async function guardResumeTick() { const g = S.guard || {}, R = g.re || {}, G2 = C.guard || GUARDDEF, step = Math.max(0, +G2.reStep || 0);
  for (const [k, r] of Object.entries(R)) { if (!r.at || Date.now() < r.at) continue; r.at = 0; saveSt();
    if (k === "all") { if (C.mode !== "off") continue; const m = (g.tripped && g.tripped.prev) || "live"; if (m !== "alert" && !C.key) continue;
      C.mode = LASTMODE = m; S.since = Date.now(); markOld(); guardReset(); saveCfg();
      await note("▶️ 자동매매를 다시 켰어요 (" + r.h + "시간 쉬고) · 모드 " + (MODEKO[m] || m) + "\n연속 손절·기준 잔고는 지금부터 다시 세요 · 24시간 안에 또 멈추면 " + (r.h + step) + "시간 뒤에 켜요"); }
    else { if (C.on[k]) continue; C.on[k] = true; g.sst = g.sst || {}; g.sst[k] = 0; S.xsince = Object.assign(S.xsince || {}, { [k]:Date.now() }); saveCfg(); saveSt();
      await note("▶️ " + (NM[k] || "이격 역추세") + " 전략을 다시 켰어요 (" + r.h + "시간 쉬고) · 24시간 안에 또 멈추면 " + (r.h + step) + "시간 뒤에 켜요"); } } }
async function guardTrip(why) {
  if (C.mode === "off") return; const g = S.guard = S.guard || {}; g.tripped = { at:Date.now(), why, prev:C.mode };
  C.mode = LASTMODE = "off"; saveCfg(); saveSt();
  await note("🛑 자동매매를 멈췄어요 — " + why + "\n새 진입은 안 하고, 이미 열린 포지션의 손절·익절은 계속 관리해요." + guardResumeSet("all") + lnMore(), 1); }
async function guardRes(st, pnl) {                    // 자동 포지션이 끝날 때마다: 손실이면 연속 손절 +1, 이익이면 0
  if (pnl == null || !isFinite(pnl)) return; const g = S.guard = S.guard || {}; g.sst = g.sst || {}; const loss = pnl < 0;
  g.streak = loss ? (g.streak || 0) + 1 : 0; g.sst[st] = loss ? (g.sst[st] || 0) + 1 : 0;
  g.last = [{ at:Date.now(), st, pnl:+pnl.toFixed(4) }].concat(g.last || []).slice(0, 20); saveSt();
  const G2 = C.guard || GUARDDEF; if (!G2.on || !loss) return;
  if (G2.scope === "st") { if (g.sst[st] >= G2.n) { g.sst[st] = 0; C.on[st] = false; saveCfg(); saveSt();
      await note("🛑 " + (NM[st] || "이격 역추세") + " — 연속 손절 " + G2.n + "번이라 이 전략만 껐어요 (다른 전략은 그대로)" + guardResumeSet(st), 1); } }
  else if (g.streak >= G2.n) await guardTrip("연속 손절 " + g.streak + "번 (마지막: " + (SHORT[st] || "이격") + " " + pnl.toFixed(2) + " USDT)"); }
async function guardCheck() {                         // 기준 잔고(자동매매를 켠 때) 대비 Trading 총자산이 loss% 줄면 멈춤 — 옮긴 돈(입금·출금)은 기준에 더하고 뺌
  const G2 = C.guard || GUARDDEF; if (!G2.lossOn || !C.key || (C.mode !== "live" && C.mode !== "confirm")) return;
  const g = S.guard = S.guard || {}, eq = await equity(); if (!(eq > 0)) return;
  if (!(g.base > 0)) { g.base = eq; g.baseAt = Date.now(); g.tin = 0; g.tinAt = 0; saveSt(); return; }
  if (Date.now() - (g.tinAt || 0) > 5 * 60e3) { try { const bl = await priv("GET", "/api/v5/account/bills?ccy=USDT&type=1&begin=" + g.baseAt); g.tin = bl.reduce((a, b) => a + (+b.balChg || 0), 0); g.tinAt = Date.now(); } catch (e) {} }
  const ref = g.base + (g.tin || 0); g.eq = eq; g.eqAt = Date.now(); g.dd = ref > 0 ? (eq / ref - 1) * 100 : 0;
  if (ref > 0 && eq <= ref * (1 - G2.loss / 100)) await guardTrip("손실 한도 " + G2.loss + "% (기준 " + ref.toFixed(2) + " → 지금 " + eq.toFixed(2) + " USDT, " + g.dd.toFixed(1) + "%)"); }

// ---------- 반대 방향 포지션 정리 (자동매매·확인 후 진입 공통) ----------
//  같은 코인에 새 신호와 반대 방향 포지션(봇·직접 연 것 모두)이 있으면 시장가로 정리하고 새로 진입 · 같은 방향이면 "same"
let FLIPIM = 0;                                               // 정리하면 풀릴 반대 포지션 증거금
async function flipOpp(instId, lg, label, dry) {          // dry: 확인만 (정리 안 함) → "same" / "opp" / "none"
  const lsm = (await acct()).posMode === "long_short_mode";
  const pos = (await priv("GET", "/api/v5/account/positions?instId=" + instId)).filter(p => p.instId === instId && +p.pos !== 0);   // 다른 코인 포지션은 절대 건드리지 않게
  const isLg = p => lsm ? p.posSide === "long" : +p.pos > 0;
  if (pos.some(p => isLg(p) === lg)) return "same";
  const opp = pos.filter(p => isLg(p) !== lg); FLIPIM = opp.reduce((a, p) => a + (+p.imr || +p.margin || 0), 0); if (!opp.length) return "none";
  if (instId === INST && S.lw && S.lw.lg !== lg) return lsm ? "none" : "lw";      // 래리 4시간 포지션은 며칠씩 들고 가는 거라 다른 전략 신호로 정리하지 않음 (양방향 모드면 따로 들어감)
  if (dry) return "opp";
  for (const p of opp) { const b = { instId, mgnMode:p.mgnMode, autoCxl:true }; if (lsm) b.posSide = p.posSide;
    await step("반대 포지션 시장가 정리", () => priv("POST", "/api/v5/trade/close-position", b)); }
  let fst = null;                                                       // 정리한 게 봇의 자동 포지션이면 어느 전략인지 (안전장치 기록용)
  if (instId === INST && S.pos && S.pos.lg !== lg) { const A = S.pos; fst = A.st;
    if (A.tpId && A.tpId !== "manual") { try { await priv("POST", "/api/v5/trade/cancel-order", { instId:INST, clOrdId:A.tpId }); } catch (e) {} }
    S.pos = null; }
  const G = S.gpos && S.gpos[instId];
  if (G && G.v === 3 && (G.side === "long") !== lg) { await g3Kill(G); delete S.gpos[instId]; fst = fst || "gap"; }
  else if (G && (G.side === "long") !== lg) { for (const c of [G.tpId, G.e2Id]) if (c) { try { await priv("POST", "/api/v5/trade/cancel-order", { instId, clOrdId:c }); } catch (e) {} }
    if (G.slId) { try { await priv("POST", "/api/v5/trade/cancel-algos", [{ algoId:G.slId, instId }]); } catch (e) {} } delete S.gpos[instId]; fst = fst || "gap"; }
  saveSt(); await sleep(1500);
  let res = ""; try { const h = (await priv("GET", "/api/v5/account/positions-history?instId=" + instId + "&limit=1"))[0];
    if (h && Date.now() - +h.uTime < 120e3) { phRec(h); const pnl = +(h.realizedPnl || h.pnl || 0); res = " · 실현 손익 " + (pnl >= 0 ? "+" : "") + pnl.toFixed(2) + " USDT"; if (fst) await guardRes(fst, pnl); } } catch (e) {}
  await note("↩ " + label + " — 반대 방향 " + opp.map(p => (isLg(p) ? "롱 " : "숏 ") + Math.abs(+p.pos) + "계약").join(", ") + "을 시장가로 정리했어요" + res);
  return "closed"; }

// ---------- 확인 후 진입: 신호 → 텔레그램·차트에 [✅ 진입] [⏭ 패스] → 진입을 누르면 진입·손절·익절까지 자동 ----------
async function tgApi(m, body) { if (!C.tg || !C.tg.token) return null; try { return await (await fetch(TG_BASE + "/bot" + C.tg.token + "/" + m, { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(body) })).json(); } catch (e) { return null; } }
async function ask(kind, data, text, ttl) {
  const pid = crypto.randomBytes(4).toString("hex"); S.pend = S.pend || {};
  S.pend[pid] = { pid, kind, data, text, at:Date.now(), exp:Date.now() + ttl, mid:null };
  const r = await tgApi("sendMessage", { chat_id:C.tg.chat, text:text + "\n⏳ " + Math.max(1, Math.round(ttl / 60e3)) + "분 안에 눌러 주세요 · " + (/직접 정리/.test(text) ? "진입하면 손절도 자동으로 걸어요 (익절은 직접)" : "진입하면 손절·익절도 자동으로 걸어요"),
    reply_markup:{ inline_keyboard:[[{ text:"✅ 진입", callback_data:"go:" + pid }, { text:"⏭ 패스", callback_data:"no:" + pid }]] } });
  if (r && r.ok && r.result) S.pend[pid].mid = r.result.message_id;
  out("확인 요청 " + pid + ": " + text.split("\n").join(" / ")); S.log.unshift({ at:Date.now(), t:"확인 요청 — " + text.split("\n").slice(-1)[0], bad:false }); saveSt(); return pid; }
async function decide(pid, act, by) {
  const P = S.pend && S.pend[pid]; if (!P) return "이미 끝난 신호예요";
  delete S.pend[pid]; saveSt();
  const mark = st => { if (P.kind === "bt") S.done[P.data.id] = st; else if (P.kind === "abs") { const g = (S.asig || []).find(x => x.at === P.data.sig.at && x.inst === P.data.sig.inst); if (g) g.act = { passed:"패스", expired:"시간 지남", go:"진입 중" }[st] || st; } else { const g = (S.gsig || []).find(x => x.at === P.data.sig.at && x.inst === P.data.sig.inst); if (g) g.act = { passed:"패스", expired:"시간 지남", go:"진입" }[st] || st; } saveSt(); };
  const fin = async t => { if (P.mid) await tgApi("editMessageText", { chat_id:C.tg.chat, message_id:P.mid, text:P.text + "\n→ " + t }); };
  if (act === "exp" || Date.now() > P.exp) { mark("expired"); await fin("⌛ 시간이 지나서 안 들어갔어요"); return "시간이 지났어요"; }
  if (act !== "go") { mark("passed"); await fin("⏭ 패스 (" + by + ")"); await note("⏭ 패스 (" + by + ") — " + P.text.split("\n").slice(-1)[0]); return "패스했어요"; }
  await fin("✅ 진입 (" + by + ") — 주문 보내는 중");
  if (P.kind === "bt") await enter(P.data, "go");
  else if (P.kind === "abs") { const d = P.data, sig = (S.asig || []).find(x => x.at === d.sig.at && x.inst === d.sig.inst) || d.sig; try { await gSerial(() => aEnter(d.inst, d.sec, d.a, d.side, sig, P.text.split("\n")[0], 1)); } catch (e) { await note("🧲 흡수 진입 실패 — " + e.message, 1); } return /^진입( \(|$)/.test(sig.act) ? "진입했어요" : sig.act; }
  else { const d = P.data; let px = d.px; try { px = +(await pub("/api/v5/market/ticker?instId=" + d.inst))[0].last || px; } catch (e) {} mark("go"); await gEnter(d.inst, d.tf, d.side, px, d.e, d.cf, d.sig, 1); }
  return "진입 주문을 보냈어요"; }
async function pendExpire() { for (const P of Object.values(S.pend || {})) if (Date.now() > P.exp) await decide(P.pid, "exp", "시간 지남"); }

// ---------- 자동 포지션 관리 ----------
async function watch() {
  const A = S.pos; if (!A) return;
  const ac = await acct(), lsm = ac.posMode === "long_short_mode", side = A.lg ? "long" : "short";
  const ps0 = (await priv("GET", "/api/v5/account/positions?instId=" + INST)).filter(p => p.instId === INST && +p.pos !== 0 && (lsm ? p.posSide === side : (+p.pos > 0) === A.lg));
  let p = ps0.find(x => x.mgnMode === (A.mgn || "isolated")) || ps0[0];
  const oq = p ? await aOthers(INST, side) : null; if (oq === -1) return; if (oq != null) p = oq > 1e-9 ? Object.assign({}, p, { pos:(+p.pos < 0 ? -1 : 1) * oq, avgPx:A.px || p.avgPx }) : null;      // 흡수 거래 수량은 빼고 봄
  if (p) {
    if (!A.tpId) {
      const ii = await inst(), avg = +p.avgPx, tp = A.tpFix || avg * (1 + (A.lg ? 1 : -1) * G), cid = "dsT" + A.id.replace(/\D/g, "").slice(0, -3) + (A.tries || 0);
      const body = { instId:INST, tdMode:p.mgnMode, side:A.lg ? "sell" : "buy", ordType:"limit", px:fTick(rTick(tp, ii.tick), ii.tick), sz:String(Math.abs(+p.pos)), clOrdId:cid };
      if (lsm) body.posSide = p.posSide; else body.reduceOnly = true;
      A.tries = (A.tries || 0) + 1;
      try { await step("익절 지정가", () => priv("POST", "/api/v5/trade/order", body)); A.tpId = cid; A.tp = +body.px; A.avg = avg; saveSt();
        await note(AUTOT.set + " 익절 지정가 " + body.px + " 걸었어요 (평단 " + fTick(avg, ii.tick) + (A.tpFix ? " · 신호 목표가)" : " → 수수료 뗀 순익 +0.75%)")); }
      catch (e) { if (A.tries >= 5) A.tpId = "manual"; saveSt(); await note("익절 지정가 걸기 실패 — " + e.message + (A.tries < 5 ? " (30초 뒤 다시)" : " — OKX 앱에서 직접 걸어 주세요"), 1); } }
    return; }
  if (!A.tpId && Date.now() - A.at < 90e3) return;
  if (A.tpId && A.tpId !== "manual") { try { await priv("POST", "/api/v5/trade/cancel-order", { instId:INST, clOrdId:A.tpId }); } catch (e) {} }
  try { const al = (await Promise.all(["conditional", "oco"].map(t => priv("GET", "/api/v5/trade/orders-algo-pending?ordType=" + t + "&instId=" + INST).catch(() => [])))).flat()
      .filter(a => +a.cTime >= A.at - 5000 && Math.abs(+a.slTriggerPx - A.sl) < 1e-6 * A.sl + 0.05);
    if (al.length) await priv("POST", "/api/v5/trade/cancel-algos", al.map(a => ({ algoId:a.algoId, instId:a.instId }))); } catch (e) {}
  let res = ""; try { const h = (await priv("GET", "/api/v5/account/positions-history?instId=" + INST + "&limit=1"))[0];
    if (h && +h.uTime >= A.at) { phRec(h); const pnl = +(h.realizedPnl || h.pnl || 0); A.pnl = pnl; let mg = 0; try { const ii = await inst(); mg = A.px && A.sz && A.lev ? A.px * A.sz * ii.ct / A.lev : 0; } catch (e) {}
      res = "\n순수익 " + (pnl >= 0 ? "+" : "") + pnl.toFixed(2) + " USDT" + (mg > 0 ? " (증거금 대비 " + (pnl >= 0 ? "+" : "") + (pnl / mg * 100).toFixed(1) + "%)" : "") + " · 종료가 " + px1(+h.closeAvgPx) + " · 수수료·펀딩비 뺀 값"; } } catch (e) {}
  S.pos = null; saveSt(); await note(autoEnd(A.pnl) + " " + (A.lg ? "롱" : "숏") + " " + INST.split("-")[0] + " · " + (SHORT[A.st] || A.st) + " 포지션 끝남" + res, A.pnl < 0); if (A.pnl != null) await guardRes(A.st, A.pnl); }


// ====================================================================
// ③ 이격 역추세 (코인): 진행 중 캔들의 EMA25 이격이 +X%면 숏 / -X%면 롱 (시장가, 1차 50%)
//    2차 50% = 1차에서 add% 더 밀린 자리 지정가 · 손절 = 처음부터 '계획 평단'(1·2차 평균) 기준 고정 (증거금 % / 가격 % / 이격도 %)
//    익절 = 1차만이면 1차가 ±tp%, 2차 체결 뒤엔 평단 ±tp% · 봉(1분~4시간)마다 따로 설정 · 같은 코인은 한 번에 하나
// ====================================================================
const GA = 2 / 26, GC = {}, GARM = {}, GII = {}, GTRY = {};   // GTRY: 이번 벌어짐에서 아직 못 들어간 신호 (1분마다 다시 시도)
const gNorm = t => String(t || "").replace(/[\d.,]+/g, "#");      // 숫자만 다른 같은 이유면 텔레그램 다시 안 보냄
const gInst = s => s.toUpperCase().replace(/[^A-Z0-9]/g, "") + "-USDT-SWAP";
const gCoins = () => [...new Set(String(C.gp.coins || "").split(/[\s,]+/).filter(Boolean).map(gInst))];
const gSym = i => i.replace("-USDT-SWAP", "");
const gTrig = (e, X, up) => up ? (1 + X) * (1 - GA) * e / (1 - (1 + X) * GA) : (1 - X) * (1 - GA) * e / (1 - (1 - X) * GA);   // 실시간 이격이 X가 되는 가격
async function gInfo(inst) { if (GII[inst]) return GII[inst]; const d = (await pub("/api/v5/public/instruments?instType=SWAP&instId=" + inst))[0];
  if (!d) throw new Error(inst + " 상품이 없어요"); return GII[inst] = { ct:+d.ctVal, lot:+d.lotSz, min:+d.minSz, tick:+d.tickSz, maxLev:+d.lever }; }
async function gBars(inst, tf) {            // 마감된 봉 + EMA25 (마감봉 기준)
  const k = inst + "|" + tf, g = GC[k], ms = GTF[tf], now = Date.now();
  if (g && now < g.lastT + 2 * ms + 4000 && now - g.at < 30 * 60e3) return g;
  const B = (await pub("/api/v5/market/candles?instId=" + inst + "&bar=" + tf + "&limit=300")).map(rowBar).filter(b => b.done).sort((a, b) => a.t - b.t);
  if (B.length < 60) throw new Error(gSym(inst) + " " + tf + " 봉이 부족해요");
  const e = emaA(B.map(b => b.c), 25), n = B.length;
  const gaps = []; for (let i = Math.max(0, n - 40); i < n; i++) gaps.push(B[i].c / e[i] - 1);
  return GC[k] = { lastT:B[n - 1].t, at:now, e:e[n - 1], gap:B[n - 1].c / e[n - 1] - 1, gaps }; }
const GTR = {};
async function gTrend(inst) {               // 중기 추세: 4시간봉 EMA50(≈8일)이 최근 12봉(2일) 동안 올랐는지
  const g = GTR[inst], now = Date.now(); if (g && now < g.lastT + 2 * GTF["4H"] + 4000 && now - g.at < 60 * 60e3) return g;
  const B = (await pub("/api/v5/market/candles?instId=" + inst + "&bar=4H&limit=300")).map(rowBar).filter(b => b.done).sort((a, b) => a.t - b.t);
  const e = emaA(B.map(b => b.c), 50), n = B.length; if (n < 80) throw new Error("4시간봉 부족");
  return GTR[inst] = { lastT:B[n - 1].t, at:now, slope:e[n - 1] / e[n - 13] - 1 }; }
const GRV = {};
async function gRvi(inst, tf) {             // 마감봉 RVI(10)·시그널 → 1 롱 우위 · -1 숏 우위 · 0 어느 쪽도 아님
  const k = inst + "|" + tf, g = GRV[k], ms = GTF[tf], now = Date.now(); if (g && now < g.lastT + 2 * ms + 4000) return g;
  const B = (await pub("/api/v5/market/candles?instId=" + inst + "&bar=" + tf + "&limit=100")).map(rowBar).filter(b => b.done).sort((a, b) => a.t - b.t), n = B.length; if (n < 40) throw new Error(tf + " 봉 부족");
  const R = rviA(B), r = R.r[n - 1], s = R.s[n - 1]; return GRV[k] = { lastT:B[n - 1].t, r, s, d:r > 0 && r > s ? 1 : r < 0 && r < s ? -1 : 0 }; }
async function gRviWarm() {                 // 신호 순간에 기다리지 않게 미리 받아 둠 (5초에 하나씩)
  if (!(C.gp.flt || {}).rv) return; const need = new Set(Object.keys(GTF).filter(k => C.gp.tf[k].on).map(k => GRVI[k])), now = Date.now();
  for (const i of gCoins()) for (const tf of need) { const g = GRV[i + "|" + tf]; if (!g || now >= g.lastT + 2 * GTF[tf] + 4000) { try { await gRvi(i, tf); } catch (e) {} return; } } }
const gRvTxt = (tf, q) => GTFKO[tf] + " RVI " + f2(q.r) + (q.r > q.s ? " > " : " < ") + "시그널 " + f2(q.s);
async function gFilter(inst, side, g, cf, btc24, tf, sig) {   // 백테스트에서 손실이 컸던 상황 거르기 (끄고 켤 수 있음)
  const F = C.gp.flt || {}, X = cf.X / 100, rec = !!F.rv, tOk = !F.anyTrend && !rec;          // anyTrend: 추세 방향 상관없이 (상승 추세 숏 금지를 안 봄) · RVI를 켜면 추세 설정은 안 씀
  if (tOk && F.trend && side === "short") { try { const t = await gTrend(inst); if (t.slope > 0) return "상승 추세(8일)라 숏 안 함"; } catch (e) {} }
  if (F.btc && btc24 != null && (side === "short" ? btc24 <= -0.03 : btc24 >= 0.03)) return "BTC는 반대로 " + (btc24 * 100).toFixed(1) + "% 움직이는 중 (이 코인만 혼자 튐)";
  if (F.slow && g.gaps) { let k = 0; for (let i = g.gaps.length - 1; i >= 0 && Math.abs(g.gaps[i]) >= X / 2; i--) k++;
    if (k > 8) return "기준 절반(" + (X * 50).toFixed(1) + "%)에서 " + k + "봉 넘게 천천히 벌어짐"; }
  if (rec) { const rt = GRVI[tf] || "4H"; let q; try { q = await gRvi(inst, rt); } catch (e) { return GTFKO[rt] + " RVI를 아직 못 불러왔어요"; }
    if (q.d !== (side === "long" ? 1 : -1)) { if (sig) sig.drop = 1; return gRvTxt(rt, q) + " — " + (side === "long" ? "롱" : "숏") + " 우위가 아님"; }        // drop: 이번 벌어짐은 버림 (백테스트와 같은 조건)
    if (sig) sig.rv = gRvTxt(rt, q); }
  return null; }
function gSL(side, E1, E2, w1, cf, ePrev, L) {    // 고정 손절가 (계획 평단 기준)
  const up = side === "short", avg = w1 * E1 + (1 - w1) * E2;
  if (cf.slm === "dev") return gTrig(ePrev, cf.slv / 100, up);
  const d = cf.slm === "price" ? cf.slv / 100 : cf.slv / 100 / (L || C.gp.lev);
  return up ? avg * (1 + d) : avg * (1 - d); }
const gSlTxt = cf => cf.slm === "price" ? "평단 " + cf.slv + "%" : cf.slm === "dev" ? "이격 " + cf.slv + "%" : "증거금 " + cf.slv + "%";
function spCheck(x) { const bad = [], chk = (v, k, nm) => { if (v == null || v === "") return; if (!(+v >= SPR[k][0] && +v <= SPR[k][1])) bad.push(nm + SPNM[k] + " " + v + " (" + SPR[k].join("~") + ")"); }; for (const k of ["hf", "h", "be", "bl"]) chk(x[k], k, "");
  if (x.wv && x.w != null) { const w = Array.isArray(x.w) ? x.w.map(Number) : []; if (w.length !== 3 || !w.every(v => v >= 1 && v <= 98) || Math.abs(w.reduce((a, b) => a + b, 0) - 100) > 0.01) bad.push("1·2·3차 증거금 비중 " + w.join("/") + " (합이 100이어야 해요)"); }
  for (const [k, t] of Object.entries(x.tf || {})) if (GTFKO[k] && t) { for (const q of ["a2", "a3", "sl", "t1", "t2", "t3"]) chk(t[q], q, GTFKO[k] + " "); if (+t.a3 <= +t.a2) bad.push(GTFKO[k] + " 3차는 2차보다 멀어야 해요"); } return bad; }
const g3On = () => !!(C.gp.sp && C.gp.sp.on), g3N = x => +(+x).toFixed(8), g3T = v => String(+(+v).toFixed(2));
const g3Txt = (tf, X) => { const r = C.gp.sp.tf[tf]; return "2차 +" + g3T(r.a2 * X) + "% · 3차 +" + g3T(r.a3 * X) + "% · 손절 평단 " + g3T(r.sl * X) + "%"; };
// 증거금(크기 nt = 증거금 × 배율)을 비중대로 나눠 각 자리 가격의 계약 수로 (너무 작으면 두 번, 한 번으로)
function g3Split(nt, px, w, ii) { const v = i => px[i] * ii.ct, fl = x => g3N(Math.floor(x / ii.lot + 1e-9) * ii.lot);
  for (let n = 3; n > 0; n--) { const W = w.slice(0, n).reduce((a, b) => a + b, 0), z = w.slice(0, n).map((x, i) => Math.max(ii.min, fl(nt * x / W / v(i)))), over = z.reduce((a, q, i) => a + q * v(i), 0) - nt;
    if (over > nt * 1e-9) { let b = 0; z.forEach((q, i) => { if (q * v(i) > z[b] * v(b)) b = i; }); z[b] = g3N(z[b] - Math.ceil(over / v(b) / ii.lot - 1e-9) * ii.lot); if (z[b] < ii.min - 1e-9) continue; } return z; } return []; }
async function g3Enter(inst, tf, side, p, cf, sig, nm, lsm, ii, lv, skip) { const up = side === "short", sg = up ? 1 : -1, sp = C.gp.sp, r = sp.tf[tf], X = cf.X / 100, f = x => fTick(rTick(x, ii.tick), ii.tick);
  const plan = (av, L) => { const mg = Math.floor(av * Math.min(100, Math.max(1, +C.gp.size || 20)) / 100 * 100) / 100; return { mg, z:g3Split(mg * L, [0, r.a2, r.a3].map(a => p * (1 + sg * a * X)), sp.w, ii) }; };
  const poor = (av, Z, L) => skip("증거금이 부족해요 (Trading " + av.toFixed(2) + " USDT의 " + C.gp.size + "% = " + Z.mg + " USDT · " + L + "배로는 최소 주문 " + ii.min + "계약이 안 돼요)", 1);
  let av = await avail(), Z = plan(av, lv); if (!Z.z.length) return poor(av, Z, lv);
  const fl = await flipOpp(inst, side === "long", nm); if (fl === "same") return skip("같은 방향 포지션이 이미 있어요");
  const LV = await crossLev(inst, lv), lvx = LV.lv; if (fl !== "none") av = await avail(); Z = plan(av, Math.min(lv, lvx)); if (!Z.z.length) return poor(av, Z, Math.min(lv, lvx));
  const id = Date.now().toString(36), a = [0, r.a2, r.a3], G = { v:3, tf, side, inst, id, at:Date.now(), lev:lvx, mgn:AMGN, mg:Z.mg, X:cf.X, sp:{ sl:r.sl, t:[r.t1, r.t2, r.t3], a, hf:sp.hf, h:sp.h, be:sp.be, bl:sp.bl }, en:Z.z.map((z, i) => ({ cid:"dg" + (i + 1) + id, sz:z, px:p * (1 + sg * a[i] * X), f:0, avg:0, fee:0, st:i ? "" : "on" })), tp:[], tpN:0, slId:null, sl:0, ph:1, half:0, be:0, pk:0, cut:0, gap:sig.gap, kept:LV.kept, str:sig.str || "" };
  S.gpos[inst] = G; saveSt();                                                     // 보내기 전에 저장 → 중간에 꺼져도 다시 켜져서 이어서 손절을 걺
  const b = { instId:inst, tdMode:AMGN, side:up ? "sell" : "buy", ordType:"market", sz:String(Z.z[0]), clOrdId:G.en[0].cid }; if (lsm) b.posSide = side;
  try { await step("1차 시장가", () => priv("POST", "/api/v5/trade/order", b)); } catch (e) { const q = await lnFind(inst, b.clOrdId); if (!q || q.state === "canceled") { delete S.gpos[inst]; saveSt(); throw e; } }
  sig.act = "진입" + (sig.n > 1 ? " (" + sig.n + "번째 시도)" : ""); sig.ok = 1;
  elogAdd({ cid:G.en[0].cid, id, at:Date.now(), inst:gSym(inst), st:"gap", tf, side, px:p, why:"이격 역추세 " + GTFKO[tf] + " " + (sig.gap > 0 ? "+" : "") + sig.gap + "% (기준 " + cf.X + "%" + (cf.cx ? " · " + gSym(inst) + " 코인별 값" : "") + ") → " + (up ? "숏" : "롱") + " · " + Z.z.length + "번 분할 (" + sp.w.join("/") + "%) · " + g3Txt(tf, cf.X) + " · " + lvx + "배 교차" }); saveSt();
  await g3Setup(G, lsm, ii); }
const g3Side = (G, lsm, open) => Object.assign({ instId:G.inst, tdMode:G.mgn, side:(G.side === "short") === !!open ? "sell" : "buy" }, lsm ? { posSide:G.side } : open ? {} : { reduceOnly:true });
const g3Avg = G => { const q = G.en.reduce((a, e) => a + e.f, 0); return q > 0 ? G.en.reduce((a, e) => a + e.f * e.avg, 0) / q : 0; }, g3Own = G => g3N(Math.max(0, G.en.reduce((a, e) => a + e.f, 0) - G.tp.reduce((a, t) => a + t.f, 0) - (G.cut || 0))), g3Stg = G => G.en.filter(e => e.f > 0).length;
async function g3SetSL(G, lsm, ii, px, sized) { const t = fTick(rTick(px, ii.tick), ii.tick), d = await priv("POST", "/api/v5/trade/order-algo", Object.assign({ ordType:"conditional", slTriggerPx:t, slOrdPx:"-1", slTriggerPxType:"last", algoClOrdId:"dgs" + G.id + (G.slN = (G.slN || 0) + 1) }, sized ? { sz:String(g3Own(G)) } : { closeFraction:"1" }, g3Side(G, lsm))); G.slId = d[0] && d[0].algoId; G.sl = +t; G.slSz = sized ? g3Own(G) : 0; G.slAt = Date.now(); saveSt(); }
// 1차 체결 확인 → 손절 → 2·3차 지정가 → 익절 (중간에 실패하면 gWatch 가 이어서)
async function g3Setup(G, lsm, ii) { const up = G.side === "short", sg = up ? 1 : -1, f = x => fTick(rTick(x, ii.tick), ii.tick), X = G.X / 100, e1 = G.en[0];
  if (!(e1.f > 0)) { let o = null; for (let i = 0; i < 5; i++) { o = await lnFind(G.inst, e1.cid); if (o && /filled|canceled/.test(o.state) && o.state !== "partially_filled") break; await sleep(400); } if ((!o || !/^(filled|canceled)$/.test(o.state)) && G.fb) o = { state:"filled", accFillSz:G.fb.f, avgPx:G.fb.px }; if (!o || !/^(filled|canceled)$/.test(o.state)) return;
    if (!(+o.accFillSz > 0)) { delete S.gpos[G.inst]; saveSt(); return note("이격 " + gSym(G.inst) + " 1차 주문이 체결되지 않아서 없던 일로 했어요", 1); }
    e1.f = +o.accFillSz; e1.avg = +o.avgPx || e1.px; e1.fee = +o.fee || -FT * e1.avg * e1.f * ii.ct; e1.st = "done"; const E1 = e1.avg; G.en.forEach((e, i) => { if (i) e.px = +f(E1 * (1 + sg * G.sp.a[i] * X)); });
    const q = G.en.reduce((a, e) => a + e.sz, 0), pa = G.en.reduce((a, e, i) => a + e.sz * (i ? e.px : E1), 0) / q, last = G.en[G.en.length - 1], lp = G.en.length > 1 ? last.px : E1; let sl = pa * (1 + sg * G.sp.sl * X); if (sg * (sl - lp) < lp * 0.003) sl = lp * (1 + sg * 0.003); G.sl = +f(sl); G.pa = pa; G.E1 = E1; saveSt(); }
  if (!G.slId && !G.slGone) try { await g3SetSL(G, lsm, ii, G.sl, G.slSz > 0); } catch (e) { await errOnce("gsl" + G.id, "이격 " + gSym(G.inst) + " 손절 걸기 실패 — " + e.message + " (5초마다 다시 시도)"); }
  if (!G.half && !G.be) for (const e of G.en) if (!e.st) try { await priv("POST", "/api/v5/trade/order", Object.assign({ ordType:"limit", px:f(e.px), sz:String(e.sz), clOrdId:e.cid }, g3Side(G, lsm, 1))); e.st = "on"; } catch (er) { const o = await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + e.cid).then(r => r[0]).catch(() => null); if (o) { e.st = "on"; continue; } if ((e.tr = (e.tr || 0) + 1) >= 3) { e.st = "gone"; await note("이격 " + gSym(G.inst) + " " + (G.en.indexOf(e) + 1) + "차 지정가 " + f(e.px) + " 걸기 실패 — " + er.message, 1); } }
  if (!G.tp.length && !G.tpGone) await g3Tp(G, lsm, ii); saveSt();
  if (!G.said) { G.said = 1; saveSt(); const n = G.en.length, tq = G.tp.filter(t => t.st === "on"); await note(AUTOT.in + " " + (up ? "🔴 숏" : "🟢 롱") + " " + gSym(G.inst) + "\n" + (G.str ? G.str + "\n" : "") + "이격 " + GTFKO[G.tf] + " " + (G.gap > 0 ? "+" : "") + G.gap + "% · 1차 " + e1.f + "계약 시장가 " + f(G.E1) + " (" + G.lev + "배 교차" + (G.kept ? ", 배율 못 바꿔 그대로" : "") + ")" + G.en.slice(1).map((e, i) => "\n" + (i + 2) + "차 " + e.sz + "계약 " + f(e.px)).join("") + (n < 3 ? "\n증거금이 작아 " + n + "번만 나눠요" : "") + "\n손절 " + f(G.sl) + " · 익절 " + tq.map(t => f(t.px) + "(" + t.sz + ")").join(" → ") + (C.demo ? " · 모의투자" : "")); } }
// 지금 단계(몇 차까지 들어갔는지)에 맞는 익절 두 개: 절반 먼저 + 나머지 전량
async function g3Tp(G, lsm, ii) { const sg = G.side === "short" ? 1 : -1, f = x => fTick(rTick(x, ii.tick), ii.tick), avg = g3Avg(G), D = G.sp.t[g3Stg(G) - 1] * G.X / 100, old = G.tp.filter(t => t.st === "on"), user = old.find(t => t.k === "f" && t.user);
  for (const t of old) { try { await aCan(G.inst, { clOrdId:t.cid }); t.st = "x"; } catch (e) { const o = await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + t.cid).then(r => r[0]).catch(() => null); if (!o || /^(live|partially_filled|filled)$/.test(o.state)) { G.re = 1; return; } t.st = "x"; } }      // 취소가 안 되면(이미 체결됐을 수도) 다음에 다시
  for (const t of old) { const o = await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + t.cid).then(r => r[0]).catch(() => null); if (o && +o.accFillSz > t.f) { t.f = +o.accFillSz; t.avg = +o.avgPx || t.px; t.fee = +o.fee || 0; } }
  const own = g3Own(G), hz = !G.half && G.sp.hf > 0 ? g3N(Math.floor(own * G.sp.hf / 100 / ii.lot + 1e-9) * ii.lot) : 0, two = hz >= ii.min && own - hz >= ii.min - 1e-9; let full = avg * (1 - sg * D); if (user && sg * (avg - user.px) > 0) full = user.px; const L = two ? [["h", avg * (1 - sg * D * G.sp.h / 100), hz], ["f", full, g3N(own - hz)]] : [["f", full, own]]; G.D = Math.abs(full / avg - 1);
  for (const [k, px, z] of L) if (z >= ii.min - 1e-9) { const t = { k, cid:"dgt" + G.id + (G.tpN = (G.tpN || 0) + 1), px:+f(px), sz:z, f:0, avg:0, fee:0, st:"", user:k === "f" && !!user }; G.tp.push(t); try { await priv("POST", "/api/v5/trade/order", Object.assign({ ordType:"limit", px:f(px), sz:String(z), clOrdId:t.cid }, g3Side(G, lsm))); t.st = "on"; } catch (e) { const o = await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + t.cid).then(r => r[0]).catch(() => null); if (o) t.st = "on"; else { G.tp.pop(); G.re = 1; await errOnce("gtp" + G.id + k, "이격 " + gSym(G.inst) + " 익절 " + f(px) + " 걸기 실패 — " + e.message + " (5초마다 다시 시도)"); } } }
  G.tpPx = +f(full); saveSt(); }
async function g3NoAdd(G) { for (const e of G.en) if (e.st === "on") { try { await aCan(G.inst, { clOrdId:e.cid }); } catch (er) { const o = await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + e.cid).then(r => r[0]).catch(() => null); if (!o || /^(live|partially_filled|filled)$/.test(o.state)) { G.na = 1; continue; } } e.st = "gone"; e.off = 1; } else if (!e.st) { e.st = "gone"; e.off = 1; } saveSt(); }
async function g3Kill(G) { for (const o of G.en.slice(1).concat(G.tp)) if (o.st === "on") await aKill(G.inst, { clOrdId:o.cid }); if (G.slId) await aKill(G.inst, { algoId:G.slId }); }
async function g3Close(G, lsm, ii, why) { const z = g3Own(G), cid = "dgx" + G.id + (G.xn = (G.xn || 0) + 1); for (const t of G.tp) if (t.st === "on") await aKill(G.inst, { clOrdId:t.cid }); await priv("POST", "/api/v5/trade/order", Object.assign({ ordType:"market", sz:String(z), clOrdId:cid }, g3Side(G, lsm))); await sleep(500); const o = await lnFind(G.inst, cid); G.tp.push({ k:"x", cid, px:G.sl, sz:z, f:z, avg:(o && +o.avgPx) || G.sl, fee:(o && +o.fee) || 0, st:"done" }); G.end = why; saveSt(); }
async function g3End(G, P, mix, ii) { await g3Kill(G); try { const l = (await acct()).posMode === "long_short_mode", x = (await priv("GET", "/api/v5/account/positions?instId=" + G.inst)).find(x => x.instId === G.inst && x.mgnMode === G.mgn && aMine(x, G.side, l)); P = x ? Math.abs(+x.pos) : 0; } catch (e) {} const q = G.side === "short" ? -1 : 1, avg = g3Avg(G), inn = G.en.reduce((a, e) => a + e.f, 0), out = G.tp.reduce((a, t) => a + t.f, 0); let pnl = null;
  if (!P && !mix && !G.mix) for (let i = 0; i < 3 && pnl == null; i++) { try { const h = (await priv("GET", "/api/v5/account/positions-history?instId=" + G.inst + "&limit=3")).find(h => +h.uTime >= G.at && (!h.direction || h.direction === G.side)); if (h) { phRec(h); pnl = +(h.realizedPnl || h.pnl || 0); } } catch (e) {} if (pnl == null) await sleep(700); }
  if (pnl == null && Math.abs(inn - out - (G.cut || 0)) < ii.lot * 0.6 && !G.cut) pnl = q * G.tp.reduce((a, t) => a + t.f * (t.avg - avg), 0) * ii.ct + G.en.concat(G.tp).reduce((a, x) => a + (x.fee || 0), 0);
  const k = g3Stg(G); delete S.gpos[G.inst]; (S.aend = S.aend || {})[G.inst + "|" + G.side] = Date.now(); saveSt(); await note(autoEnd(pnl) + " " + (G.side === "short" ? "숏" : "롱") + " " + gSym(G.inst) + " · 이격 " + G.tf + " 끝남 (" + k + "차까지" + (G.half ? " · 절반 먼저 익절" : "") + (G.end ? " · " + G.end : "") + ")" + (pnl != null ? "\n순수익 " + (pnl >= 0 ? "+" : "") + pnl.toFixed(2) + " USDT" + (G.mg ? " (증거금 대비 " + (pnl >= 0 ? "+" : "") + (pnl / G.mg * 100).toFixed(1) + "%)" : "") + " · 수수료·펀딩비 뺀 값" : ""), pnl != null && pnl < 0); if (pnl != null) await guardRes("gap", pnl); }
async function g3Watch(G, all, lsm) { const inst = G.inst, up = G.side === "short", sg = up ? 1 : -1, ii = await gInfo(inst), tl = ii.lot * 0.6, f = x => fTick(rTick(x, ii.tick), ii.tick), sym = gSym(inst), now = Date.now();
  if (!(G.en[0].f > 0)) { const x = all.find(x => x.instId === inst && x.mgnMode === G.mgn && aMine(x, G.side, lsm)); if (now - G.at > 20e3 && x && Math.abs(+x.pos) >= G.en[0].sz - tl) G.fb = { f:G.en[0].sz, px:+x.avgPx }; return g3Setup(G, lsm, ii); }      // fb: 주문 조회가 계속 안 돼도 포지션이 보이면 체결된 것으로 보고 손절부터 검
  const p = all.find(x => x.instId === inst && x.mgnMode === G.mgn && aMine(x, G.side, lsm)), P = p ? Math.abs(+p.pos) : 0, mix = aL(inst, G.side).length > 0; if (p) gSee(inst, G.side); if (mix) G.mix = 1;
  let grow; const get = c => priv("GET", "/api/v5/trade/order?instId=" + inst + "&clOrdId=" + c).then(r => r[0]).catch(() => null);
  for (const e of G.en) if (e.st === "on") { const o = await get(e.cid); if (!o) continue; if (+o.accFillSz > e.f + 1e-9) { if (!e.f) G.gr = G.en.indexOf(e) + 1; else G.re = 1; e.f = +o.accFillSz; e.avg = +o.avgPx || e.px; e.fee = +o.fee || 0; } if (o.state === "filled") e.st = "done"; else if (/cancel/.test(o.state)) { e.st = "gone"; if (!e.off && p) await note("이격 " + sym + " " + (G.en.indexOf(e) + 1) + "차 지정가가 지워진 걸 확인했어요 — 다시 걸지 않아요"); } else if (+o.px > 0) e.px = +o.px; }
  for (const t of G.tp) if (t.st === "on") { const o = await get(t.cid); if (!o) continue; if (+o.accFillSz > t.f) { t.f = +o.accFillSz; t.avg = +o.avgPx || t.px; t.fee = +o.fee || 0; } if (o.state === "filled") t.st = "done"; else if (/cancel/.test(o.state)) { t.st = "gone"; if (!G.tpGone) G.tpMiss = 1; } else if (+o.px > 0 && Math.abs(+o.px - t.px) > ii.tick / 2) { t.px = +o.px; t.user = 1; if (t.k === "f") { G.tpPx = t.px; G.D = Math.abs(t.px / g3Avg(G) - 1); } await note("이격 " + sym + " 익절가를 " + o.px + "(으)로 바꾸신 걸 확인했어요 — 그대로 둘게요"); } }
  if (G.slId) { const x = (await priv("GET", "/api/v5/trade/orders-algo-pending?ordType=conditional&instId=" + inst)).find(z => z.algoId === G.slId);
    if (x) { G.slMiss = 0; if (+x.slTriggerPx > 0 && now - (G.slAt || 0) > 6000 && Math.abs(+x.slTriggerPx - G.sl) > ii.tick / 2) { G.sl = +x.slTriggerPx; G.slUser = 1; await note("이격 " + sym + " 손절가를 " + x.slTriggerPx + "(으)로 바꾸신 걸 확인했어요 — 그대로 둘게요"); } }
    else { const d = (await priv("GET", "/api/v5/trade/order-algo?algoId=" + G.slId).catch(() => []))[0]; if (d && /effective/.test(d.state || "")) { const oid = d.ordId || (d.ordIdList || [])[0], o = oid ? (await priv("GET", "/api/v5/trade/order?instId=" + inst + "&ordId=" + oid).catch(() => []))[0] : null; if (!o || o.state !== "live") { const z = g3Own(G); if (z > 0) G.tp.push({ k:"s", cid:"", px:G.sl, sz:z, f:z, avg:(o && +o.avgPx) || G.sl, fee:(o && +o.fee ? +o.fee * Math.min(1, z / (+o.accFillSz || z)) : 0), st:"done" }); G.slId = null; G.end = G.be ? "평단 위 손절" : "손절"; } }
      else if (d && d.state === "canceled" && P > tl) { if ((G.slMiss = (G.slMiss || 0) + 1) >= 3) { G.slId = null; G.slGone = 1; await note("이격 " + sym + " 손절 주문이 지워진 걸 확인했어요 — 봇이 다시 걸지 않아요 (주의: 손절 없음)", 1); } } else if (d && /fail/.test(d.state || "")) { G.slId = null; await note("이격 " + sym + " 손절 주문이 실패해서 다시 걸어요", 1); } } }
  let own = g3Own(G), base = P; if (own < tl) return g3End(G, P, mix, ii); if (mix) { const b = await aOthers(inst, G.side); if (b === -1) return saveSt(); base = b == null ? P : b; }
  if (base < tl) { if (now - G.at > 10e3 && (G.gone = (G.gone || 0) + 1) >= 2) return g3End(G, P, mix, ii); return saveSt(); } G.gone = 0;
  if (base < own - tl) { if ((G.less = (G.less || 0) + 1) >= 2) { G.cut = g3N((G.cut || 0) + own - base); own = g3Own(G); G.less = 0; G.re = 1; if (own < tl) return g3End(G, P, mix, ii); } } else G.less = 0;      // 직접 일부 정리 → 남은 만큼만
  grow = G.gr || 0; G.gr = 0; const stg = g3Stg(G), avg = g3Avg(G); G.ph = stg; G.E2 = (G.en.find(e => e.st === "on") || {}).px || null; if (grow) { G.pk = 0; G.half = 0; G.re = 1; }
  if (G.tpMiss && !G.re && ++G.tpMiss > 4) { G.tpMiss = 0; G.tpGone = 1; await note("이격 " + sym + " 익절 주문이 지워진 걸 확인했어요 — 봇이 다시 걸지 않아요"); }      // 포지션이 줄거나 끝나면서 같이 취소된 게 아닌지 몇 번 더 보고 판단
  if (G.re && !G.tpGone) { G.re = 0; G.tpMiss = 0; try { await g3Tp(G, lsm, ii); } catch (e) { G.re = 1; saveSt(); throw e; } }
  if (grow) await note(AUTOT.add + " " + sym + " · 이격 " + grow + "차 체결 · 평단 " + f(avg) + " · 익절 " + (G.tpGone ? "직접 지우신 상태" : G.tp.filter(t => t.st === "on").map(t => f(t.px)).join(" → ")) + " · 손절 " + (G.slGone ? "직접 지우신 상태" : f(G.sl)));
  if (!G.half && G.tp.some(t => t.k === "h" && t.st === "done")) { G.half = 1; await g3NoAdd(G); await note(AUTOT.set + " 이격 " + sym + " 절반을 먼저 익절했어요 (" + f(G.tp.filter(t => t.k === "h" && t.st === "done").pop().px) + ") — 추가 진입은 취소, 남은 " + g3Own(G) + "계약은 " + f(G.tpPx) + "까지 기다려요"); }
  if (G.na) { G.na = 0; await g3NoAdd(G); }
  const px = gWsFresh(inst) ? GWS.px[inst] : +((await pub("/api/v5/market/ticker?instId=" + inst))[0] || {}).last; if (px > 0) G.pk = Math.max(G.pk || 0, sg * (avg - px) / avg);
  if (px > 0 && G.sp.be > 0 && !G.be && !G.slGone && G.pk >= G.D * G.sp.be / 100 && G.pk >= G.sp.bl / 100 + 5e-4) { const s = avg * (1 - sg * G.sp.bl / 100);      // 전량 익절에 가까이 감 → 손절을 평단보다 살짝 이익인 자리로
    await g3NoAdd(G); if (sg * (s - px) <= px * 1e-4) { await g3Close(G, lsm, ii, "평단 근처까지 되돌아와 시장가로 정리"); return g3End(G, P > own + tl ? P : 0, mix || P > own + tl, ii); }
    if (sg * (G.sl - +f(s)) > ii.tick / 2) { const mixQ = P > own + tl; if (mixQ) { const o = G.slId; await g3SetSL(G, lsm, ii, s, 1); if (o) await aKill(inst, { algoId:o }); } else if (G.slId) { try { await priv("POST", "/api/v5/trade/amend-algos", { instId:inst, algoId:G.slId, newSlTriggerPx:f(s), newSlOrdPx:"-1", newSlTriggerPxType:"last" }); G.sl = +f(s); G.slAt = now; } catch (e) { const o = G.slId; await g3SetSL(G, lsm, ii, s); await aKill(inst, { algoId:o }); } } else G.sl = +f(s); await note(AUTOT.set + " 이격 " + sym + " 익절에 가까워져서 손절을 평단보다 이익인 " + f(s) + "(으)로 옮겼어요"); } G.be = 1; saveSt(); }
  if (G.slId && G.slSz > 0 && Math.abs(G.slSz - g3Own(G)) > tl) { try { await priv("POST", "/api/v5/trade/amend-algos", { instId:inst, algoId:G.slId, newSz:String(g3Own(G)) }); G.slSz = g3Own(G); } catch (e) { const o = G.slId; await g3SetSL(G, lsm, ii, G.sl, 1); await aKill(inst, { algoId:o }); } }
  if (!G.slId && !G.slGone || G.en.some(e => !e.st)) await g3Setup(G, lsm, ii);
  if (!G.slGone && px > 0 && G.sl > 0 && sg * (px - G.sl * (1 + sg * 5e-4)) > 0) { if ((G.bad = (G.bad || 0) + 1) >= 2) { G.bad = 0; await g3Close(G, lsm, ii, "손절가를 지났는데 안 닫혀서 시장가로 정리"); return g3End(G, P > own + tl ? P : 0, mix || P > own + tl, ii); } } else G.bad = 0;      // 거래소 손절이 안 먹었을 때 대신 닫음
  saveSt(); }
const G3K = {}; function g3Fast(inst, p) { const G = S.gpos && S.gpos[inst]; if (!G || G.v !== 3 || !(G.en[0].f > 0)) return; const sg = G.side === "short" ? 1 : -1, avg = g3Avg(G), m = sg * (avg - p) / avg; if (m > (G.pk || 0)) G.pk = m;
  const hit = G.en.some(e => e.st === "on" && sg * (p - e.px) >= 0) || G.tp.some(t => t.st === "on" && sg * (t.px - p) >= 0) || (G.sp.be > 0 && !G.be && G.D > 0 && G.pk >= G.D * G.sp.be / 100 && G.pk >= G.sp.bl / 100 + 5e-4) || (G.sl > 0 && !G.slGone && sg * (p - G.sl) >= 0); if (!hit) return; const now = Date.now(); if (now - (G3K[inst] || 0) < 1000) return; G3K[inst] = now; setTimeout(() => gSerial(() => gWatch()), 150); }      // 체결될 자리에 닿으면 5초를 기다리지 않고 바로 확인

let GBUSY = false;
// ⚡ 실시간 시세 (OKX 공개 웹소켓 tickers, 0.1초 단위) — 가격이 바뀔 때마다 바로 이격 확인 (끊기면 아래 5초 확인이 대신)
const GWS = { ws:null, ok:false, px:{}, o24:{}, at:{}, subs:new Set(), tries:0, last:0, chk:{}, since:0 };
const WS_URL = process.env.OKX_WS || "wss://ws.okx.com:8443/ws/v5/public";
function gWsWant() { const w = C.on.gap && C.mode !== "off" ? new Set(gCoins().concat([INST])) : S.lw || (C.lw.sig && LWC.R && LWC.R.cur) ? new Set([INST]) : new Set(); lnCoins().forEach(i => w.add(i)); aL().forEach(G => w.add(G.inst)); Object.keys(S.gpos || {}).forEach(i => w.add(i)); if (C.on.abs && C.mode !== "off") aCoins().forEach(i => w.add(i)); return w; }
function gWsSync() {                                                         // 봐야 할 코인이 바뀌면 구독 맞춤
  const W2 = GWS, want = gWsWant(); if (typeof WebSocket === "undefined") return;
  if (!want.size) { if (W2.ws) { try { W2.ws.close(); } catch (e) {} } return; }
  if (!W2.ws) return gWsOpen();
  if (!W2.ok) return;
  const add = [...want].filter(i => !W2.subs.has(i)), del = [...W2.subs].filter(i => !want.has(i));
  if (add.length) { W2.ws.send(JSON.stringify({ op:"subscribe", args:add.map(i => ({ channel:"tickers", instId:i })) })); add.forEach(i => W2.subs.add(i)); }
  if (del.length) { W2.ws.send(JSON.stringify({ op:"unsubscribe", args:del.map(i => ({ channel:"tickers", instId:i })) })); del.forEach(i => W2.subs.delete(i)); } }
function gWsOpen() {
  const W2 = GWS; let ws; try { ws = new WebSocket(WS_URL); } catch (e) { return; } W2.ws = ws; W2.ok = false; W2.subs = new Set();
  ws.onopen = () => { W2.ok = true; W2.tries = 0; W2.since = Date.now(); gWsSync(); };
  ws.onmessage = ev => { W2.last = Date.now(); const t = typeof ev.data === "string" ? ev.data : ""; if (t === "pong") return; let m; try { m = JSON.parse(t); } catch (e) { return; }
    if (!m.data || !m.arg || m.arg.channel !== "tickers") return;
    for (const d of m.data) { const i = d.instId, p = +d.last; if (!(p > 0)) continue; W2.px[i] = p; W2.o24[i] = +d.open24h; W2.at[i] = Date.now();
      lnFast(i, p); aFast(i, p); g3Fast(i, p); if (i !== INST || gCoins().includes(INST)) gFast(i); } };
  ws.onclose = () => { if (W2.ws === ws) { W2.ws = null; W2.ok = false; W2.subs = new Set(); W2.tries++; if (gWsWant().size) setTimeout(gWsSync, Math.min(30e3, 2e3 * W2.tries)); } };
  ws.onerror = () => { try { ws.close(); } catch (e) {} }; }
setInterval(() => { const W2 = GWS; if (W2.ws && W2.ok) { try { W2.ws.send("ping"); } catch (e) {} if (Date.now() - W2.last > 60e3) { try { W2.ws.close(); } catch (e) {} } } }, 20e3).unref();   // 30초 조용하면 끊기므로 · unref: 'dantabot version' 같은 짧은 명령이 안 끝나는 일 없게
const gWsFresh = i => GWS.ok && Date.now() - (GWS.at[i] || 0) < 10e3;
const gBtc24 = () => { const p = GWS.px[INST], o = GWS.o24[INST]; return gWsFresh(INST) && o > 0 ? p / o - 1 : null; };
// 진입·관리는 한 번에 하나씩 (실시간 확인이 여러 코인에서 동시에 와도 동시 개수·같은 코인 중복이 안 꼬이게)
let GQ = Promise.resolve(); const gSerial = fn => (GQ = GQ.then(fn, fn).catch(e => errOnce("gapq", "이격 처리 중 오류 — " + e.message)));
function gFast(inst) {                                                       // 시세가 올 때마다 (코인마다 0.2초에 한 번까지)
  const now = Date.now(); if (now - (GWS.chk[inst] || 0) < 200 || !C.on.gap || C.mode === "off") return; GWS.chk[inst] = now;
  gCheck(inst, GWS.px[inst], gBtc24()).catch(e => errOnce("gapws", "이격 실시간 확인 중 오류 — " + e.message)); }
async function gTick() {
  if (GBUSY) return; GBUSY = true;
  try {
    if (S.gpos && Object.keys(S.gpos).length && C.key) await gSerial(() => gWatch());
    gWsSync(); if (C.on.gap && C.mode !== "off") await gRviWarm();
    if (!C.on.gap || C.mode === "off") return;
    const coins = gCoins(); if (!coins.length) return;
    const stale = coins.filter(i => !gWsFresh(i)); if (!stale.length) return;   // 실시간 시세가 잘 오면 여기선 안 봄
    const px = {}; let btc24 = gBtc24();
    await Promise.all(stale.map(async i => { try { px[i] = +(await pub("/api/v5/market/ticker?instId=" + i))[0].last; } catch (e) {} }));
    if (btc24 == null) { try { const t = (await pub("/api/v5/market/ticker?instId=" + INST))[0]; btc24 = +t.last / +t.open24h - 1; if (!isFinite(btc24)) btc24 = null; } catch (e) {} }
    for (const inst of stale) if (px[inst] > 0) await gCheck(inst, px[inst], btc24);
  } catch (e) { await errOnce("gap", "이격 전략 확인 중 오류 — " + e.message); }
  finally { GBUSY = false; } }
async function gCheck(inst, p0, btc24) {                                     // 한 코인: 켠 봉마다 지금 가격의 이격 확인 → 기준 넘으면 신호
  if (!C.on.gap || C.mode === "off" || !(p0 > 0)) return;
  const tfs = Object.keys(GTF).filter(k => C.gp.tf[k] && C.gp.tf[k].on);
      for (const tf of tfs) { const cf = gCf(inst, tf), X = cf.X / 100, k = inst + "|" + tf;
        let g; try { g = await gBars(inst, tf); } catch (e) { continue; }
        if (GARM[k] === undefined) GARM[k] = Math.abs(g.gap) < X;                                      // 막 켜졌을 때 이미 벌어진 채 마감돼 있으면 다음 준비까지 기다림
        if (g.rearmT !== g.lastT) { g.rearmT = g.lastT; if (Math.abs(g.gap) < X / 2) { GARM[k] = true; delete GTRY[k]; } }   // 마감 이격이 기준의 절반 안으로 돌아오면 다시 준비
        if (!GARM[k]) continue;                                                                             // 이번 벌어짐에서 이미 들어갔으면 다음 준비까지 기다림
        const p = GWS.px[inst] > 0 && gWsFresh(inst) ? GWS.px[inst] : p0, gap = p / (GA * p + (1 - GA) * g.e) - 1;
        if (Math.abs(gap) < X) continue;
        const side = gap > 0 ? "short" : "long", now = Date.now(), T = GTRY[k] && GTRY[k].side === side ? GTRY[k] : null;
        if (T && (now - T.at < 60e3 || now < (T.sig.hold || 0))) continue;                                                               // 못 들어간 신호: 기준 넘어 있는 동안 1분마다 다시
        let sig;
        if (T) { sig = T.sig; Object.assign(sig, { at:now, gap:+(gap * 100).toFixed(2), px:p, n:(sig.n || 1) + 1 }); const ix = S.gsig.indexOf(sig); if (ix) { if (ix > 0) S.gsig.splice(ix, 1); S.gsig.unshift(sig); } }
        else { sig = { at:now, inst:gSym(inst), tf, side, gap:+(gap * 100).toFixed(2), px:p, act:"", n:1 }; S.gsig.unshift(sig); }
        GTRY[k] = { side, at:now, sig };
        const why = await gFilter(inst, side, g, cf, btc24, tf, sig); if (why && sig.drop) { GARM[k] = false; delete GTRY[k]; }
        if (why) { const a = "약한 신호: " + why, rep = gNorm(sig.why) === gNorm(a); sig.why = a; sig.act = a + (sig.n > 1 ? " · " + sig.n + "번째 확인" : ""); saveSt();
          if (!rep) out("이격 " + tf + " " + gSym(inst) + " " + sig.gap + "% → 약한 신호라 건너뜀 (" + why + ")" + (sig.drop ? " · 이번 벌어짐은 넘김" : " · 기준 넘어 있는 동안 1분마다 다시 확인")); continue; }
        sig.str = (side === "long" ? "🟢 롱 신호" : "🔴 숏 신호") + (sig.rv ? " (" + sig.rv + ")" : "");
        if (C.mode === "confirm") { GARM[k] = false; delete GTRY[k]; sig.act = "확인 기다림"; saveSt();
          await ask("gap", { inst, tf, side, px:p, e:g.e, cf, sig }, (sig.str || (side === "long" ? "🟢 롱 신호" : "🔴 숏 신호")) + "\n이격 " + tf + " " + gSym(inst) + " " + (gap > 0 ? "+" : "") + sig.gap + "% → " + (side === "short" ? "숏" : "롱") +
            (g3On() ? " · 1차 시장가 + " + g3Txt(tf, cf.X) + " · " : " · 1차 50% 시장가 + 2차 " + cf.add + "% 더 밀리면 · 손절 " + gSlTxt(cf) + " · 익절 " + cf.tp + "% · ") + C.gp.lev + "배", 10 * 60e3); continue; }
        if (C.mode === "alert") { GARM[k] = false; delete GTRY[k]; sig.act = "알림"; saveSt(); await note((sig.str ? sig.str + " · " : "") + "이격 " + tf + " " + gSym(inst) + " " + (gap > 0 ? "+" : "") + sig.gap + "% → " + (side === "short" ? "숏" : "롱") + " 자리 (알림만) · 지금 " + p); continue; }
        sig.via = gWsFresh(inst) ? "ws" : "5s";
        await gSerial(() => gEnter(inst, tf, side, p, g.e, cf, sig));
        if (sig.ok) { GARM[k] = false; delete GTRY[k]; } } }                                              // 실제로 들어갔을 때만 이번 벌어짐 끝
// 정리 직후 재진입 막기: 같은 코인·같은 방향 포지션이 끝나면(직접 정리·손절·익절 모두) 그때의 신호 봉이 끝날 때까지 다시 안 들어감 (봉 끝 직전에 정리했으면 최소 1분)
//  OKX 포지션 기록으로 확인하고, 기록이 늦게 올라올 때를 대비해 봇이 마지막으로 본 시각(GSEE)도 같이 봄 → { at:정리한 때, until } / null · 확인을 못 하면 오류
const GSEE = {}, gSee = (inst, side) => { GSEE[inst + "|" + side] = Date.now(); };
async function gHold(inst, side, tf) {
  const h = await priv("GET", "/api/v5/account/positions-history?instType=SWAP&instId=" + inst + "&limit=20");
  const at = Math.max(GSEE[inst + "|" + side] || 0, ...h.filter(x => x.instId === inst && x.direction === side).map(x => +x.uTime || 0)), ms = GTF[tf]; if (!(at > 0)) return null;
  const until = Math.max((Math.floor(at / ms) + 1) * ms, at + 60e3); return Date.now() < until ? { at, until } : null; }
async function gEnter(inst, tf, side, p, ePrev, cf, sig, go) {      // go: 텔레그램 '진입' 버튼으로 직접 고른 것
  const nm = "이격 " + tf + " " + gSym(inst) + " " + (side === "short" ? "숏" : "롱");
  const skip = (why, bad) => { const a = "건너뜀: " + why, rep = gNorm(sig.why) === gNorm(a); sig.why = a; sig.act = a + (sig.n > 1 ? " · " + sig.n + "번째 시도" : ""); saveSt();
    return rep ? null : note(nm + " 건너뜀 — " + why + " · 기준 넘어 있는 동안 1분마다 다시 시도해요", bad); };
  const up = side === "short", lsm = (await acct()).posMode === "long_short_mode"; let lv = Math.max(1, Math.min(50, Math.round(+C.gp.lev || 5)));
  try {
    const ii = await gInfo(inst); if (lv > ii.maxLev) lv = ii.maxLev;          // 이 코인 최대 배율보다 높으면 최대 배율로 (예전엔 건너뜀)
    // 들어갈 수 있는지 먼저 다 확인 — 안 되면 반대 포지션 정리·배율 변경 같은 건 아무것도 안 함
    const fl0 = await flipOpp(inst, side === "long", nm, 1); if (fl0 === "same") { gSee(inst, side); return skip("같은 방향 포지션이 이미 있어요"); }
    if (!go) { let h; try { h = await gHold(inst, side, tf); } catch (e) { return skip("방금 정리한 포지션이 있는지 확인하지 못했어요"); }
      if (h) { const w = "건너뜀: 방금 " + (up ? "숏" : "롱") + "을 정리해서 " + kst(h.until) + "까지 다시 안 들어가요", rep = gNorm(sig.why) === gNorm(w); sig.why = sig.act = w; sig.hold = h.until; saveSt();
        return rep ? null : note("⏸ " + nm + " 건너뜀 — 방금(" + kst(h.at) + ") " + (up ? "숏" : "롱") + "을 정리해서, 이 " + GTFKO[tf] + "봉이 끝나는 " + kst(h.until) + "까지 다시 안 들어가요 · 그 뒤에도 이격이 기준을 넘어 있으면 들어가요"); } }
    if (fl0 === "lw") return skip("래리 4시간 포지션(반대 방향)을 들고 있어요 (단방향 모드라 같이 못 들어감)");
    if (Object.keys(S.gpos).length >= C.gp.maxPos) return skip("동시 최대 " + C.gp.maxPos + "개 다 찼어요");
    if (g3On()) { await g3Enter(inst, tf, side, p, cf, sig, nm, lsm, ii, lv, skip); return; }                       // 3번 분할
    const szOf = (av, L) => { const mg = Math.floor(av * Math.min(100, Math.max(1, +C.gp.size || 20)) / 100 * 100) / 100, tot = +(Math.floor(mg * L / (p * ii.ct) / ii.lot + 1e-9) * ii.lot).toFixed(6);
      let s1 = +(Math.floor(tot / 2 / ii.lot + 1e-9) * ii.lot).toFixed(6), s2 = +(Math.round((tot - s1) / ii.lot) * ii.lot).toFixed(6);
      if (!(s1 >= ii.min) && tot >= ii.min) { s1 = tot; s2 = 0; }                                       // 반으로 나누면 최소 주문보다 작으면 1차로 전부 (2차 없음)
      return { mg, s1, s2:s2 >= ii.min ? s2 : 0 }; };
    const poor = (av, Z, L) => skip("증거금이 부족해요 (Trading " + av.toFixed(2) + " USDT의 " + C.gp.size + "% = " + Z.mg + " USDT · " + L + "배로는 최소 주문 " + ii.min + "계약(" + gSym(inst) + " 약 " + (ii.min * ii.ct * p / L).toFixed(2) + " USDT)이 안 돼요)", 1);
    let av = await avail(), Z = szOf(av, lv); if (!(Z.s1 >= ii.min)) return poor(av, Z, lv);
    const fl = await flipOpp(inst, side === "long", nm);     // 반대 방향 포지션은 시장가로 정리, 같은 방향이면 건너뜀
    if (fl === "same") return skip("같은 방향 포지션이 이미 있어요");
    const LV = await crossLev(inst, lv), lvx = LV.lv, lvz = Math.min(lv, lvx);  // 교차 배율 (바꾸지 못하면 지금 배율) · 크기는 설정 배율 넘지 않게
    if (fl !== "none") av = await avail();                                     // 반대 포지션 정리로 풀린 증거금 반영
    Z = szOf(av, lvz); if (!(Z.s1 >= ii.min)) return poor(av, Z, lvz);
    const mg = Z.mg, sz1 = Z.s1, sz2 = Z.s2;
    const f = x => fTick(rTick(x, ii.tick), ii.tick), id = Date.now().toString(36);
    const b1 = { instId:inst, tdMode:AMGN, side:up ? "sell" : "buy", ordType:"market", sz:String(sz1), clOrdId:"dg1" + id }; if (lsm) b1.posSide = side;
    await step("1차 시장가", () => priv("POST", "/api/v5/trade/order", b1));
    let E1 = p; await sleep(1200);
    try { const q = (await priv("GET", "/api/v5/account/positions?instId=" + inst)).find(x => x.instId === inst && +x.pos !== 0); if (q && +q.avgPx > 0) E1 = +q.avgPx; } catch (e) {}
    const E2 = up ? E1 * (1 + cf.add / 100) : E1 * (1 - cf.add / 100), w1 = sz2 ? sz1 / (sz1 + sz2) : 1;
    let SL = gSL(side, E1, E2, sz2 ? w1 : 0.5, cf, ePrev, lvz);
    if (up ? SL <= E1 : SL >= E1) SL = up ? E1 * 1.005 : E1 * 0.995;
    const no2 = !sz2 || (up ? SL <= E2 : SL >= E2);                 // 손절가가 2차 자리보다 안쪽이면 2차는 안 걸음
    const G = { tf, side, inst, E1, E2:no2 ? null : E2, sl:+f(SL), tp:cf.tp, sz1, sz2:no2 ? 0 : sz2, lev:lvx, mgn:AMGN, at:Date.now(), ph:1, id, cf:Object.assign({}, cf), mg };
    S.gpos[inst] = G; sig.act = "진입" + (sig.n > 1 ? " (" + sig.n + "번째 시도)" : ""); sig.ok = 1;
    elogAdd({ cid:"dg1" + id, id, at:Date.now(), inst:gSym(inst), st:"gap", tf, side, px:E1,
      why:"이격 역추세 " + GTFKO[tf] + " " + (sig.gap > 0 ? "+" : "") + sig.gap + "% (기준 " + cf.X + "%" + (cf.cx ? " · " + gSym(inst) + " 코인별 값" : "") + ") → " + (up ? "숏" : "롱") +
        " · 2차 " + (no2 ? "없음" : "+" + cf.add + "%") + " · 익절 " + cf.tp + "% · 손절 " + gSlTxt(cf) + " · " + lvx + "배 교차" });
    saveSt();
    const cl = { side:up ? "buy" : "sell" }, posx = lsm ? { posSide:side } : { reduceOnly:true };
    try { const d = await step("손절", () => priv("POST", "/api/v5/trade/order-algo", Object.assign({ instId:inst, tdMode:AMGN, ordType:"conditional", slTriggerPx:f(SL), slOrdPx:"-1", slTriggerPxType:"last", closeFraction:"1", algoClOrdId:"dgs" + id }, cl, posx)));
      G.slId = d[0] && d[0].algoId; } catch (e) { await note(nm + " 손절 주문 실패 — " + e.message + " (5초마다 다시 시도)", 1); }
    const tp1 = up ? E1 * (1 - cf.tp / 100) : E1 * (1 + cf.tp / 100);
    try { await step("익절", () => priv("POST", "/api/v5/trade/order", Object.assign({ instId:inst, tdMode:AMGN, ordType:"limit", px:f(tp1), sz:String(sz1), clOrdId:"dgt" + id + "0" }, cl, posx))); G.tpId = "dgt" + id + "0"; G.tpPx = +f(tp1); G.tpSz = sz1; }
    catch (e) { await note(nm + " 익절 주문 실패 — " + e.message, 1); }
    if (!no2) { const b2 = { instId:inst, tdMode:AMGN, side:up ? "sell" : "buy", ordType:"limit", px:f(E2), sz:String(G.sz2), clOrdId:"dg2" + id }; if (lsm) b2.posSide = side;
      try { await step("2차 지정가", () => priv("POST", "/api/v5/trade/order", b2)); G.e2Id = "dg2" + id; } catch (e) { await note(nm + " 2차 주문 실패 — " + e.message, 1); } }
    saveSt();
    await note(AUTOT.in + " " + (up ? "🔴 숏" : "🟢 롱") + " " + gSym(inst) + "\n" + (sig.str ? sig.str + "\n" : "") + nm + " 1차 " + sz1 + "계약 시장가 (" + lvx + "배 교차" + (LV.kept ? "(배율 못 바꿔 그대로)" : "") + ", 이격 " + sig.gap + "%) · 평단 " + f(E1) + (no2 ? " · 2차 없음 (" + (sz2 ? "손절가가 2차 자리보다 안쪽" : "증거금이 작아 1차로 전부") + ")" : " · 2차 " + G.sz2 + "계약 " + f(E2)) +
      " · 손절 " + f(SL) + " (" + gSlTxt(cf) + ") · 익절 " + f(tp1) + (C.demo ? " · 모의투자" : ""));
  } catch (e) { if (S.gpos[inst] && !S.gpos[inst].E1 && S.gpos[inst].v !== 3) delete S.gpos[inst];
    if (!sig.ok) { const a = "실패: " + e.message, rep = gNorm(sig.why) === gNorm(a); sig.why = a; sig.act = "실패" + (sig.n > 1 ? " · " + sig.n + "번째 시도" : ""); saveSt(); if (!rep) await note(nm + " 주문 실패 — " + e.message + " · 기준 넘어 있는 동안 1분마다 다시 시도해요", 1); }
    else { saveSt(); await note(nm + " 진입 뒤 처리 중 오류 — " + e.message, 1); } } }
async function gWatch() {
  const lsm = (await acct()).posMode === "long_short_mode";
  const all = (await priv("GET", "/api/v5/account/positions?instType=SWAP")).filter(x => +x.pos !== 0);
  for (const inst of Object.keys(S.gpos)) { const G = S.gpos[inst], up = G.side === "short";
    if (G.v === 3) { try { await g3Watch(G, all, lsm); } catch (e) { await errOnce("g3w" + inst, "이격 " + gSym(inst) + " 관리 중 오류 — " + e.message + " (5초마다 다시 시도)"); } continue; }
    const pp = all.filter(x => x.instId === inst && (lsm ? x.posSide === G.side : (+x.pos < 0) === up)), gm = G.mgn || "isolated"; let p = pp.find(x => x.mgnMode === gm) || pp[0];
    const oq = p ? await aOthers(inst, G.side) : null; if (oq === -1) continue; if (oq != null) p = oq > 1e-9 ? Object.assign({}, p, { pos:(up ? -1 : 1) * oq, avgPx:G.E2 && oq > G.sz1 + 1e-9 ? (G.E1 * G.sz1 + G.E2 * (oq - G.sz1)) / oq : G.E1 }) : null;      // 흡수 거래 수량은 빼고 봄
    const ii = await gInfo(inst), f = x => fTick(rTick(x, ii.tick), ii.tick), cl = { side:up ? "buy" : "sell" }, posx = lsm ? { posSide:G.side } : { reduceOnly:true };
    if (p) { gSee(inst, G.side); const sz = Math.abs(+p.pos), avg = +p.avgPx, grow = sz > G.sz1 + ii.lot / 2 && sz !== G.tpSz;
      if (grow || Date.now() - (G.chkAt || 0) > 30e3) { G.chkAt = Date.now(); await gSync(G, inst, ii); }
      if (!G.slId && !G.slGone) { try { const d = await priv("POST", "/api/v5/trade/order-algo", Object.assign({ instId:inst, tdMode:gm, ordType:"conditional", slTriggerPx:f(G.sl), slOrdPx:"-1", slTriggerPxType:"last", closeFraction:"1" }, cl, posx));
          G.slId = d[0] && d[0].algoId; saveSt(); await note("이격 " + gSym(inst) + " 손절 " + f(G.sl) + " 다시 걸었어요"); } catch (e) { await errOnce("gsl" + inst, "이격 " + gSym(inst) + " 손절 걸기 실패 — " + e.message + " · OKX 앱에서 직접 확인해 주세요"); } }
      if (grow) {          // 2차 체결 → 평단 기준 익절로 옮김 (직접 바꾼 익절가는 그대로, 직접 지웠으면 새로 안 걸음)
        if (G.ph === 1) { G.ph = 2; await note(AUTOT.add + " " + gSym(inst) + " · 이격 2차 체결 · 평단 " + f(avg) + " · 손절 " + (G.slGone ? "직접 지우신 상태" : f(G.sl) + (G.slUser ? " (직접 바꾼 값)" : " 그대로"))); }
        if (G.tpGone) { G.tpSz = sz; saveSt(); await note("이격 " + gSym(inst) + " 익절 주문을 직접 지우셔서 새로 걸지 않았어요 — 필요하면 차트나 OKX 앱에서 걸어 주세요"); continue; }
        if (G.tpId) { try { await priv("POST", "/api/v5/trade/cancel-order", { instId:inst, clOrdId:G.tpId }); } catch (e) {} }
        const tp = G.tpUser ? G.tpPx : up ? avg * (1 - G.tp / 100) : avg * (1 + G.tp / 100), cid = "dgt" + G.id + (G.tpN = (G.tpN || 0) + 1);
        try { await priv("POST", "/api/v5/trade/order", Object.assign({ instId:inst, tdMode:gm, ordType:"limit", px:f(tp), sz:String(sz), clOrdId:cid }, cl, posx)); G.tpId = cid; G.tpPx = +f(tp); G.tpSz = sz; G.avg = avg;
          await note(AUTOT.set + " 이격 " + gSym(inst) + " 익절 " + f(tp) + " · " + sz + "계약 (" + (G.tpUser ? "직접 바꾼 익절가 유지" : "평단 " + (up ? "-" : "+") + G.tp + "%") + ")"); }
        catch (e) { G.tpId = null; G.tpSz = sz; await note("이격 " + gSym(inst) + " 평단 익절 걸기 실패 — " + e.message, 1); }
        saveSt(); }
      continue; }
    if (Date.now() - G.at < 20e3) continue;
    // 포지션 끝남 → 남은 주문 정리
    for (const c of [G.tpId, G.e2Id]) if (c) { try { await priv("POST", "/api/v5/trade/cancel-order", { instId:inst, clOrdId:c }); } catch (e) {} }
    if (G.slId) { try { await priv("POST", "/api/v5/trade/cancel-algos", [{ algoId:G.slId, instId:inst }]); } catch (e) {} }
    let res = "", pnl = 0, got = false; try { const h = (await priv("GET", "/api/v5/account/positions-history?instId=" + inst + "&limit=1"))[0];
      if (h && +h.uTime >= G.at) { phRec(h); got = true; pnl = +(h.realizedPnl || h.pnl || 0); res = "\n순수익 " + (pnl >= 0 ? "+" : "") + pnl.toFixed(2) + " USDT" + (G.mg ? " (증거금 대비 " + (pnl >= 0 ? "+" : "") + (pnl / G.mg * 100).toFixed(1) + "%)" : "") + " · 수수료·펀딩비 뺀 값"; } } catch (e) {}
    delete S.gpos[inst]; saveSt(); await note(autoEnd(got ? pnl : null) + " " + (up ? "숏" : "롱") + " " + gSym(inst) + " · 이격 " + G.tf + " 끝남 (" + (G.ph === 2 ? "2차까지" : "1차만") + ")" + res, pnl < 0); if (got) await guardRes("gap", pnl); } }

async function gSync(G, inst, ii) {        // OKX에 실제로 걸려 있는 익절·손절을 읽어 옴 (차트·OKX 앱에서 직접 바꾼 값 존중)
  const half = ii.tick / 2;
  if (G.tpId && !G.tpGone) { try { const o = (await priv("GET", "/api/v5/trade/order?instId=" + inst + "&clOrdId=" + G.tpId))[0];
      if (o) { if (o.state === "canceled" || o.state === "mmp_canceled") { G.tpGone = true; G.tpId = null; await note("이격 " + gSym(inst) + " 익절 주문이 지워진 걸 확인했어요 — 봇이 다시 걸지 않아요"); }
        else if (Math.abs(+o.px - G.tpPx) > half) { G.tpUser = true; G.tpPx = +o.px; await note("이격 " + gSym(inst) + " 익절가를 " + o.px + "(으)로 바꾸신 걸 확인했어요 — 그대로 둘게요"); } } } catch (e) {} }
  if (G.slId && !G.slGone) { try { const al = await priv("GET", "/api/v5/trade/orders-algo-pending?ordType=conditional&instId=" + inst), a = al.find(x => x.algoId === G.slId);
      if (a) { if (Math.abs(+a.slTriggerPx - G.sl) > half) { G.slUser = true; G.sl = +a.slTriggerPx; await note("이격 " + gSym(inst) + " 손절가를 " + a.slTriggerPx + "(으)로 바꾸신 걸 확인했어요 — 그대로 둘게요"); } }
      else { const h = await priv("GET", "/api/v5/trade/orders-algo-history?ordType=conditional&instId=" + inst + "&algoId=" + G.slId).catch(() => []);
        const st = h[0] && h[0].state; if (st === "canceled") { G.slGone = true; await note("이격 " + gSym(inst) + " 손절 주문이 지워진 걸 확인했어요 — 봇이 다시 걸지 않아요 (주의: 손절 없음)", 1); } } } catch (e) {} }
  saveSt(); }
function gStatusLines() {
  const L = [], on = Object.keys(GTF).filter(k => C.gp.tf[k].on);
  L.push("이격 역추세: " + (C.on.gap ? (GWS.ok ? "⚡실시간 · " : "⏱5초 확인 · ") + on.map(k => k + " " + C.gp.tf[k].X + "%").join(", ") + " · RVI " + (C.gp.flt.rv ? "켬" : "끔") + " · " + C.gp.lev + "배 · 잔고의 " + C.gp.size + "% · 동시 " + C.gp.maxPos + "개" + (g3On() ? " · 3번 분할 " + C.gp.sp.w.join("/") + "%" + on.map(k => "\n  " + k + ": " + g3Txt(k, C.gp.tf[k].X)).join("") : " · 손절 " + (on[0] ? gSlTxt(C.gp.tf[on[0]]) : "-")) : "꺼짐"));
  if (C.on.gap && Object.keys(C.gp.cx || {}).length) L.push("  코인별: " + cxTxt(C.gp.cx));
  for (const G of Object.values(S.gpos || {})) L.push("  " + G.tf + " " + gSym(G.inst) + " " + (G.side === "short" ? "숏" : "롱") + " " + (G.ph > 1 ? G.ph + "차까지 " : "1차 ") + "· 손절 " + G.sl + (G.tpPx ? " · 익절 " + G.tpPx : "") + " · " + kst(G.at));
  return L; }

// ====================================================================
// ④ 래리 4시간 (BTC) — 신호 텔레그램 + (켜면) 자동 진입
//   ★만: 래리 조건 4개 + 1시간 RSI + 24시간 체결 쏠림이 모두 맞은 신호 (체결 자료를 못 받으면 ★로 안 치고 안 들어감, 받을 때까지 다시 시도)
//   진입: 4시간봉 마감 때 ★ 신호면 시장가 · 손절: 신호 종가 ∓ ATR×sl (주문에 같이 걸림)
//   익절·청산: 반대 ★ 신호(4시간봉 마감) 또는 4시간 이격 반대쪽 X% 신호(실시간) 중 먼저 → 이 전략이 산 수량만 시장가로 정리
//   모드가 꺼짐·알림만이어도 이미 열린 래리 포지션의 청산은 계속 관리 · 다른 전략·직접 연 포지션은 건드리지 않음
// ====================================================================
const LWC = { b1:[], R:null, key:"", busy:false, why:"", tk:[], tkm:new Map(), st:null, sk:"", stNext:0 };
const BNF_ = process.env.BN_BASE || "https://fapi.binance.com";
// ★ 확인용 시장가 체결량 (바이낸스 선물 4시간봉 · 공개 자료 · 백테스트와 같은 자료)
function lwCalc() { const B = W.b4.slice(-600), st = lwStarCalc(B, LWC.b1, LWC.tkm); LWC.st = new Map(B.map((b, i) => [b.t + H4, st[i]])); LWC.R = lwRun(B, LWC.b1, { N:C.lw.N, sl:C.lw.sl, X:C.lw.X, pick:(i, r) => r > 0 ? st[i].l : st[i].s }); }
const lwKnown = () => LWC.sk === LWC.key, lwPend = () => !lwKnown() && !!LWC.R && LWC.R.all[LWC.R.n - 1] !== 0;      // pend: 래리 조건은 맞았는데 ★ 확인을 아직 못 한 봉
async function lwStarLoad() { if (!LWC.R || lwKnown() || Date.now() < LWC.stNext) return; LWC.stNext = Date.now() + (lwPend() ? 20e3 : 60e3);
  try { const r = await fetch(BNF_ + "/fapi/v1/klines?symbol=BTCUSDT&interval=4h&limit=620", { signal:AbortSignal.timeout(6000) }), j = await r.json(); if (!Array.isArray(j)) throw new Error("바이낸스 " + r.status);
    const rows = j.filter(x => +x[0] <= LWC.t4 - H4).map(x => [+x[0], +x[5], +x[9]]); if (!rows.length || rows[rows.length - 1][0] !== LWC.t4 - H4) throw new Error("마지막 4시간봉이 아직 없어요");
    LWC.tk = rows; LWC.tkm = new Map(rows.map(x => [x[0], [x[1], x[2]]])); lwCalc(); LWC.sk = LWC.key; }
  catch (e) { if (LWC.stLog !== LWC.key) { LWC.stLog = LWC.key; console.log("래리 ★ 확인 자료: " + e.message); } } }
const lwStarOf = (t, side) => { const q = LWC.st && LWC.st.get(t); return !q || q.rsi == null || q.tk == null ? null : { ok:side > 0 ? q.l : q.s, rsi:q.rsi, tk:q.tk }; };
const lwStarTxt = z => z ? "1시간 RSI " + z.rsi.toFixed(0) + " · 24시간 체결 " + (z.tk >= 0 ? "매수" : "매도") + " 쪽 " + Math.abs(z.tk).toFixed(1) + "%" : "";
const lwNeed = () => !!(C.lw.sig || C.on.lw || S.lw);
const lwKey = t4 => t4 + "|" + C.lw.N + "|" + C.lw.sl + "|" + C.lw.X;
const lwPct = (a, b) => (a >= b ? "+" : "−") + Math.abs((a / b - 1) * 100).toFixed(1) + "%";
async function lwLoad() {                     // 4시간봉 + 1시간봉이 둘 다 같은 시각까지 마감됐을 때만 계산
  const now = Date.now(), lc4 = W.b4.length ? W.b4[W.b4.length - 1].t + H4 : 0; if (!W.b4.length || now >= lc4 + H4 + 15e3) await load4();
  const t4 = W.b4[W.b4.length - 1].t + H4, end1 = () => LWC.b1.length ? LWC.b1[LWC.b1.length - 1].t + 3600e3 : 0;
  if (LWC.key === lwKey(t4) && LWC.R) { await lwStarLoad(); return true; }
  if (end1() < t4) { let ok = false;
    if (LWC.b1.length >= 1500) { const B = (await pub("/api/v5/market/candles?instId=" + INST + "&bar=1H&limit=100")).map(rowBar).filter(b => b.done).sort((a, b) => a.t - b.t);
      if (B.length && B[0].t <= end1()) { const m = new Map(LWC.b1.map(b => [b.t, b])); B.forEach(b => m.set(b.t, b)); LWC.b1 = [...m.values()].sort((a, b) => a.t - b.t).slice(-2400); ok = true; } }
    if (!ok) LWC.b1 = (await candles("1H", 2400)).slice(-2400); }
  if (end1() < t4) return false;                                                    // 1시간봉이 아직 안 들어옴 → 다음 번에
  LWC.key = lwKey(t4); LWC.t4 = t4; LWC.stNext = 0; lwCalc(); await lwStarLoad(); return true; }
const lwTpTxt = (lg, R) => "익절 기준 — 둘 중 먼저\n ① 래리 " + (lg ? "숏★" : "롱★") + " 신호가 나올 때 (4시간봉 마감)\n ② 4시간 이격 " + (lg ? "+" : "−") + C.lw.X + "% " + (lg ? "숏" : "롱") + " 신호 (지금 기준 약 " + px1(lg ? R.tgt.up : R.tgt.dn) + ")";
const lwWhyTxt = (lg, K) => "%R " + K.wr.toFixed(0) + " (" + (lg ? "−80 돌파 뒤 −50 위" : "−20 이탈 뒤 −50 아래") + ") · 기준선 " + px1(lg ? K.up : K.dn) + (lg ? " 위" : " 아래") + " 마감 · RVI " + f2(K.rvi) + (lg ? " > " : " < ") + f2(K.sig) + " · 1H ADX " + K.adx.toFixed(0);
function lwSigTxt(s, R) { const z = lwStarOf(s.due, s.lg ? 1 : -1); return "📣 [래리 ★ 신호] " + (s.lg ? "🟢 롱★" : "🔴 숏★") + " BTC\n진입가 약 " + px1(s.close) + " (지금 시장가)\n손절 " + px1(s.sl) + " (" + lwPct(s.sl, s.close) + " · ATR " + C.lw.sl + "배)\n" + lwTpTxt(s.lg, R) + "\n근거: " + lwWhyTxt(s.lg, R.last) + (z ? "\n★ 근거: " + lwStarTxt(z) : ""); }
function lwSigOf(R, t4) { const r = R.raw[R.n - 1]; if (!r) return null; const c = W.b4[W.b4.length - 1].c, lg = r > 0; return { st:"lw", id:"L" + t4, lg, close:c, sl:c - r * C.lw.sl * R.atr, atr:R.atr, tSig:t4 - H4, due:t4, ready:true, ms:H4 }; }
async function lwTick() {
  if (!lwNeed()) return; if (!await lwLoad()) return;
  const R = LWC.R, t4 = LWC.t4, s = lwSigOf(R, t4), A = S.lw, B = W.b4.slice(-600);
  if (A && C.key) { try { await lwWatch(); } catch (e) { await errOnce("lwwatch", "래리 4시간 포지션 확인 오류 — " + e.message); }                                               // 열린 포지션: 끝났는지·손절 주문이 살아 있는지
    if (S.lw) { const q = A.lg ? 1 : -1; let out_ = null;                            // 진입 뒤 마감된 봉에서 반대 신호가 있었는지 (봇이 쉬던 동안 것도)
      for (let i = R.n - 1; i >= 0 && B[i].t + H4 > A.t4; i--) { if (R.raw[i] === -q) out_ = "반대(" + (A.lg ? "숏★" : "롱★") + ") 신호"; else if (R.gs[i] === -q && !out_ && q * (B[i].c - A.px) > 0) out_ = "4시간 이격 " + C.lw.X + "% 신호"; }
      if (out_) await lwClose(out_); } }
  // ---- 신호 알림 (새로 마감된 4시간봉에서만 한 번) ----
  if (lwPend() && Date.now() - t4 > 5 * 60e3 && S.lwW !== t4) { S.lwW = t4; saveSt(); const lg = R.all[R.n - 1] > 0; await note("래리 " + (lg ? "롱" : "숏") + " 조건은 맞았는데 ★ 확인을 못 했어요 — 체결 자료(바이낸스)를 못 받는 중이에요. " + (C.on.lw ? "확인될 때까지 안 들어가고 " + kst(t4 + WIN) + "까지 다시 시도해요" : "2시간 안에 확인되면 다시 알려 드려요"), 1); }
  if (S.lwT !== t4 && (lwKnown() || Date.now() - t4 > 2 * 36e5)) { const first = !S.lwT; S.lwT = t4; saveSt();
    if (C.lw.sig && !first && Date.now() - t4 < 2 * 36e5) { const T = R.trades[R.trades.length - 1], e = R.trades.filter(x => x.xt != null && x.xt > t4 - H4 && x.xt <= t4 || x.xt === t4 - H4).slice(-1)[0];
      if (e && S.lwX !== e.t && !(A && A.lg === e.side > 0)) { S.lwX = e.t; await tg(lwEndTxt(e)); }
      if (T && T.t === t4 && s) await tg(lwSigTxt(s, R) + "\n" + (C.on.lw ? C.mode === "live" ? "🤖 자동 진입: 켜짐 → 바로 주문해요" : C.mode === "confirm" ? "🤖 자동 진입: 확인 후 진입" : "🤖 자동 진입은 켜져 있지만 서버 모드가 '" + MODEKO[C.mode] + "'이라 주문은 안 해요" : "🤖 자동 진입: 꺼짐 (신호만)")); } }
  // ---- 자동 진입 ----
  if (!s) LWC.why = lwPend() && C.on.lw ? "★ 확인 자료(바이낸스 체결)를 아직 못 받았어요" : "";
  if (s && S.lw && S.lw.lg === s.lg && !S.done[s.id]) { S.done[s.id] = "hold"; saveSt(); }                     // 이미 같은 방향으로 들고 있던 봉 (바로 손절돼도 다음 4시간봉까지 다시 안 들어감)
  if (!s || !C.on.lw || S.done[s.id]) return;
  if (C.mode !== "live" && C.mode !== "confirm") return;
  if (s.due < Math.max(S.since, (S.xsince || {}).lw || 0)) { S.done[s.id] = "old"; saveSt(); return; }     // 켜기 전에 마감된 봉 신호로는 안 들어감
  if (Date.now() - s.due > WIN) { S.done[s.id] = LWC.why ? "skip" : "missed"; saveSt(); return LWC.why ? null : note("래리 " + (s.lg ? "롱★" : "숏★") + " 진입 시각 " + kst(s.due) + "을 놓쳤어요 — 늦게 들어가지 않아요", 1); }
  await lwEnter(s); }
const lwEndTxt = e => "🏁 [래리 ★ 신호 끝] " + (e.side > 0 ? "롱★" : "숏★") + " BTC — " + ({ sl:"손절가 닿음", opp:"반대 ★ 신호 (익절 기준 ①)", gap:"4시간 이격 신호 (익절 기준 ②)" }[e.why] || "") + "\n진입 " + px1(e.e) + " → " + px1(e.x) + " (" + (e.ret >= 0 ? "+" : "−") + Math.abs(e.ret).toFixed(1) + "%, 수수료 전)";
async function lwEnter(s, how) {
  const nm = "래리 4시간 " + (s.lg ? "롱★" : "숏★"), side = s.lg ? "long" : "short", L = C.lw, q = s.lg ? 1 : -1, R = LWC.R;
  if (C.mode === "confirm" && how !== "go") { S.done[s.id] = "asked"; saveSt();
    return ask("bt", s, (s.lg ? "🟢 롱 신호" : "🔴 숏 신호") + "\n" + nm + " — 진입가 약 " + px1(s.close) + " · 손절 " + px1(s.sl) + " (" + lwPct(s.sl, s.close) + ") · 익절: 반대 ★ 신호 또는 4시간 이격 " + L.X + "% 신호 중 먼저 · 잔고 " + L.size + "% × " + L.lev + "배", Math.max(5 * 60e3, s.due + WIN - Date.now())); }
  // 못 들어가면 30분 안에는 다시 시도 (같은 이유면 텔레그램은 한 번만) · 버튼으로 진입할 때는 바로 결과를 알려 줌
  const skip = why => { const rep = gNorm(LWC.why) === gNorm(why); LWC.why = why; if (how === "go") S.done[s.id] = "skip"; saveSt(); return rep && how !== "go" ? null : note(nm + " 아직 못 들어감 — " + why + (how === "go" ? "" : " · " + kst(s.due + WIN) + "까지 다시 시도해요"), 1); };
  let sent = false;
  try {
    const ii = await inst(), A = await acct(), lsm = A.posMode === "long_short_mode"; if (A.acctLv === "1") return skip("현물 전용 계정 모드라 선물 주문이 안 돼요");
    if (S.lw) { if (S.lw.lg === s.lg) return; await lwClose("반대(" + (s.lg ? "롱★" : "숏★") + ") 신호"); if (S.lw) return skip("반대쪽 래리 포지션 정리가 아직 안 끝났어요"); }
    const pos = (await priv("GET", "/api/v5/account/positions?instId=" + INST)).filter(p => p.instId === INST && +p.pos !== 0), isLg = p => lsm ? p.posSide === "long" : +p.pos > 0;
    if (pos.some(p => isLg(p) === s.lg)) { gSee(INST, side); return skip("같은 방향 BTC 포지션이 이미 있어요"); }
    if (how !== "go") { let h; try { h = await gHold(INST, side, "4H"); } catch (e) { return skip("방금 정리한 포지션이 있는지 확인하지 못했어요"); }
      if (h) { S.done[s.id] = "skip"; saveSt(); return note("⏸ " + nm + " 건너뜀 — 방금(" + kst(h.at) + ") " + (s.lg ? "롱" : "숏") + "을 정리해서 이 4시간봉 안에는 다시 안 들어가요"); } }
    if (!lsm && pos.length) return skip("반대 방향 BTC 포지션이 있어요 (단방향 모드라 같이 못 들어감 — 직접 연 포지션은 안 건드려요)");
    const px = +((await pub("/api/v5/market/ticker?instId=" + INST))[0] || {}).last; if (!(px > 0)) return skip("현재가를 못 받았어요");
    if (q * (px - s.sl) <= 0) return skip("지금 가격이 이미 손절가를 넘었어요");
    if (q * (px - s.close) > 0.5 * s.atr) return skip("신호 가격에서 너무 멀어졌어요 (" + lwPct(px, s.close) + ")");
    const av = await avail(), mg = Math.floor(av * L.size) / 100, sz = +(Math.floor(mg * L.lev / (px * ii.ct) / ii.lot + 1e-9) * ii.lot).toFixed(6);
    if (!(sz >= ii.min)) return skip("증거금이 부족해요 (Trading " + av.toFixed(2) + " USDT의 " + L.size + "% × " + L.lev + "배로는 최소 주문 " + ii.min + "계약(약 " + (ii.min * ii.ct * px).toFixed(1) + " USDT어치)이 안 돼요)");
    // 지금 교차 배율이 설정보다 높으면 그대로 둠 (크기는 설정대로라 위험은 같고, 직접 하는 거래의 배율을 안 바꿈)
    let lvx = 0; try { const d = (await priv("GET", "/api/v5/account/leverage-info?instId=" + INST + "&mgnMode=cross"))[0]; lvx = +(d && d.lever) || 0; } catch (e) {}
    if (lvx < L.lev) lvx = (await crossLev(INST, L.lev)).lv;
    if (lvx < L.lev) return skip("교차 배율을 " + L.lev + "배로 못 올렸어요 (지금 " + lvx + "배)");
    const f = x => fTick(rTick(x, ii.tick), ii.tick), id = Math.floor(s.due / 1000), cid = "dsL" + id, slc = "dls" + id;
    const body = { instId:INST, tdMode:AMGN, side:s.lg ? "buy" : "sell", ordType:"market", sz:String(sz), clOrdId:cid, attachAlgoOrds:[{ attachAlgoClOrdId:slc, slTriggerPx:f(s.sl), slOrdPx:"-1", slTriggerPxType:"last" }] }; if (lsm) body.posSide = side;
    S.done[s.id] = "sending"; saveSt(); sent = true; await step("주문", () => priv("POST", "/api/v5/trade/order", body)); S.done[s.id] = "sent"; LWC.why = "";
    S.lw = { id:s.id, lg:s.lg, sz, lev:lvx, mgn:AMGN, px, sl:+f(s.sl), at:Date.now(), t4:s.due, cid, slc, n:0 }; saveSt();
    await sleep(1200); try { const o = (await priv("GET", "/api/v5/trade/order?instId=" + INST + "&clOrdId=" + cid))[0]; if (o && +o.avgPx > 0) S.lw.px = +o.avgPx; } catch (e) {}
    elogAdd({ cid, at:Date.now(), inst:"BTC", st:"lw", tf:"4H", side, px:S.lw.px, why:nm + " · " + (R && R.last ? lwWhyTxt(s.lg, R.last) + " · " : "") + "손절 " + f(s.sl) + " · 익절 반대 신호/이격 " + L.X + "% · " + lvx + "배 교차" }); saveSt();
    await note(AUTOT.in + " " + (s.lg ? "🟢 롱" : "🔴 숏") + " BTC\n" + nm + " → " + sz + "계약 시장가 (잔고 " + L.size + "% × " + L.lev + "배 크기 · 교차 " + lvx + "배)\n진입가 " + px1(S.lw.px) + "\n손절 " + f(s.sl) + " (" + lwPct(s.sl, S.lw.px) + ")\n" + (R ? lwTpTxt(s.lg, R) : "") + (C.demo ? "\n모의투자" : ""));
  } catch (e) { if (sent) S.done[s.id] = "fail"; saveSt(); if (sent) await note(nm + " 주문 실패 — " + e.message, 1); else return skip(e.message); } }
async function lwPos(A) { const lsm = (await acct()).posMode === "long_short_mode", side = A.lg ? "long" : "short";
  const ps = (await priv("GET", "/api/v5/account/positions?instId=" + INST)).filter(p => p.instId === INST && +p.pos !== 0 && (lsm ? p.posSide === side : (+p.pos > 0) === A.lg)); let p = ps.find(x => x.mgnMode === A.mgn) || ps[0] || null; const oq = p ? await aOthers(INST, side) : null; if (oq != null && oq !== -1) p = oq > 1e-9 ? Object.assign({}, p, { pos:(+p.pos < 0 ? -1 : 1) * oq }) : null; return { lsm, p }; }
async function lwAlgo(A) { const L = (await Promise.all(["conditional", "oco"].map(t => priv("GET", "/api/v5/trade/orders-algo-pending?ordType=" + t + "&instId=" + INST)))).flat(); return L.find(a => a.algoClOrdId === A.slc) || null; }
async function lwWatch() {                    // 손절됐거나 직접 정리했는지, 손절 주문이 남아 있는지
  const A = S.lw; if (!A || Date.now() - A.at < 60e3) return; const { lsm, p } = await lwPos(A), al = await lwAlgo(A);
  if (al) { if (!p) { try { await priv("POST", "/api/v5/trade/cancel-algos", [{ algoId:al.algoId, instId:INST }]); } catch (e) {} return lwEnd("직접 정리", null); } return; }
  let st = null; try { st = (await priv("GET", "/api/v5/trade/order-algo?algoClOrdId=" + A.slc))[0]; } catch (e) {}
  if (st && st.state === "effective") return lwEnd("손절가 닿음", st.ordId ? "ordId=" + st.ordId : null, A.sl);
  if (!p) return lwEnd(st ? "직접 정리" : "포지션 끝남", null);
  // 포지션은 있는데 손절 주문이 없음 → 다시 걸기
  if ((A.n || 0) >= 5) return; A.n = (A.n || 0) + 1; const ii = await inst(), slc = "dls" + Math.floor(A.t4 / 1000) + "r" + A.n, sz = Math.min(A.sz, Math.abs(+p.pos));
  const b = { instId:INST, tdMode:p.mgnMode, side:A.lg ? "sell" : "buy", ordType:"conditional", sz:String(sz), slTriggerPx:fTick(rTick(A.sl, ii.tick), ii.tick), slOrdPx:"-1", slTriggerPxType:"last", algoClOrdId:slc }; if (lsm) b.posSide = p.posSide; else b.reduceOnly = true;
  try { await step("손절 다시 걸기", () => priv("POST", "/api/v5/trade/order-algo", b)); A.slc = slc; A.n = 0; saveSt(); await note("래리 4시간 손절 주문이 없어져서 다시 걸었어요 — " + b.slTriggerPx + " · " + sz + "계약"); }
  catch (e) { saveSt(); await note("래리 4시간 손절 주문을 못 걸었어요 — " + e.message + (A.n < 5 ? " (30초 뒤 다시)" : " — OKX 앱에서 직접 걸어 주세요"), 1); } }
async function lwClose(why) {                 // 이 전략 수량만 시장가 정리 → 그다음 손절 주문 취소
  const A = S.lw; if (!A) return; const { lsm, p } = await lwPos(A); if (!p) return lwEnd("직접 정리", null);
  A.x = (A.x || 0) + 1; const sz = Math.min(A.sz, Math.abs(+p.pos)), cid = "dlc" + Math.floor(A.t4 / 1000) + "x" + A.x, b = { instId:INST, tdMode:p.mgnMode, side:A.lg ? "sell" : "buy", ordType:"market", sz:String(sz), clOrdId:cid }; if (lsm) b.posSide = p.posSide; else b.reduceOnly = true;
  let al = null; try { al = await lwAlgo(A); } catch (e) {}
  try { await step("래리 청산", () => priv("POST", "/api/v5/trade/order", b)); } catch (e) { saveSt(); return errOnce("lwclose", "래리 4시간 청산 실패 (" + why + ") — " + e.message + " · 다시 시도해요"); }
  if (al) { try { await priv("POST", "/api/v5/trade/cancel-algos", [{ algoId:al.algoId, instId:INST }]); } catch (e) {} }
  await sleep(1200); return lwEnd(why, "clOrdId=" + cid); }
async function lwEnd(why, ref, xpx) { const A = S.lw; if (!A) return; S.lw = null; S.lwX = A.t4; saveSt(); const q = A.lg ? 1 : -1; let x = xpx || 0, pnl = null, est = "";
  try { const ii = await inst(), no = A.px * A.sz * ii.ct; let o = null; if (ref) try { o = (await priv("GET", "/api/v5/trade/order?instId=" + INST + "&" + ref))[0]; } catch (e) {}
    if (o && +o.avgPx > 0) { x = +o.avgPx; pnl = q * (x / A.px - 1) * no + (+o.fee || -0.0005 * no) - 0.0005 * no; est = "진입 수수료는 추정"; }
    try { const H = (await priv("GET", "/api/v5/account/positions-history?instId=" + INST + "&limit=5")).filter(h => h.instId === INST && +h.uTime >= A.at && (!h.direction || (h.direction === "long") === A.lg)); H.forEach(phRec); if (!x && H[0]) x = +H[0].closeAvgPx; } catch (e) {}
    if (pnl == null && x > 0) { pnl = q * (x / A.px - 1) * no - 0.001 * no; est = "추정"; } } catch (e) {}
  await note(autoEnd(pnl) + " " + (A.lg ? "롱" : "숏") + " BTC · 래리 4시간 — " + why + "\n진입 " + px1(A.px) + (x > 0 ? " → " + px1(x) + " (" + lwPct(x, A.px) + ")" : "") + " · " + A.sz + "계약" + (pnl != null ? "\n순수익 약 " + (pnl >= 0 ? "+" : "") + pnl.toFixed(2) + " USDT (펀딩비 빼기 전" + (est ? " · " + est : "") + ")" : ""), pnl < 0);
  if (pnl != null) await guardRes("lw", pnl); }
async function lwFast() {                     // 5초마다: 익절 기준 ②(4시간 이격)를 실시간으로 · 신호만 보는 중이면 손절·익절 도달 알림
  if (BUSY || LWC.busy || !LWC.R) return; const R = LWC.R, V = R.cur, A = S.lw; if (!A && !(C.lw.sig && V)) return; if (Date.now() >= LWC.t4 + H4) return;   // 새 봉은 lwTick이 다시 계산
  LWC.busy = true;
  try { const px = gWsFresh(INST) ? GWS.px[INST] : +((await pub("/api/v5/market/ticker?instId=" + INST))[0] || {}).last; if (!(px > 0)) return;
    const hit = lg => R.tgt.ok && (lg ? px >= R.tgt.up : px <= R.tgt.dn), pr = (lg, e) => (lg ? 1 : -1) * (px - e) > 0;
    if (A && C.key && hit(A.lg) && pr(A.lg, A.px)) { R.tgt.ok = false; await lwClose("4시간 이격 " + (A.lg ? "+" : "−") + C.lw.X + "% " + (A.lg ? "숏" : "롱") + " 신호"); }
    else if (!A && V && C.lw.sig && S.lwX !== V.t) { const lg = V.side > 0, sl = lg ? px <= V.sl : px >= V.sl, tp = hit(lg) && pr(lg, V.e);
      if (sl || tp) { S.lwX = V.t; saveSt(); await tg(lwEndTxt({ side:V.side, why:sl ? "sl" : "gap", e:V.e, x:px, ret:V.side * (px / V.e - 1) * 100 })); } } }
  catch (e) { await errOnce("lwfast", "래리 4시간 실시간 확인 오류 — " + e.message); } finally { LWC.busy = false; } }

// ---------- 한 번 확인 (30초마다) ----------
let BUSY = false, LASTMODE = null;
async function tick(force) {
  if (BUSY) return; BUSY = true;
  try {
    C = loadCfg();
    if (LASTMODE !== null && C.mode !== LASTMODE) {                       // dantabot mode … 로 바뀜 → 그 전에 지난 신호는 건너뜀
      if (C.mode !== "off") { S.since = Date.now(); markOld(); guardReset(); } guardResumeCancel();
      await note("모드 바뀜: " + ({ off:"꺼짐", alert:"알림만", confirm:"확인 후 진입", live:"자동 주문" }[C.mode] || C.mode)); }
    LASTMODE = C.mode;
    await tgPoll();
    if (C.mode !== "off" || force) await loadBars(force);
    try { if (W.b4.length) W.osc = await oscBtc(); } catch (e) {}
    try { await pendExpire(); } catch (e) {}
    try { await guardResumeTick(); } catch (e) {}
    try { await guardCheck(); } catch (e) {}
    if (S.pos && C.key) await watch();
    for (let k = 0; LWC.busy && k < 40; k++) await sleep(250);                         // 실시간 청산이 진행 중이면 끝날 때까지
    try { await lwTick(); } catch (e) { await errOnce("lw" + e.message.slice(0, 30), "래리 4시간 확인 중 오류 — " + e.message); }
    try { await closeWatch(); } catch (e) {}
    if (C.mode !== "off") {
      const due = [].concat(C.on.bnf ? W.sig : [], C.on.pat ? W.psig : [], C.on.patx ? W.xsig.patx : [], C.on.fab ? W.xsig.fab : []).filter(s => s.ready && !s.bad && !s.skip && !S.done[s.id]).sort((a, b) => a.due - b.due);
      for (const s of due) {
        if (s.due < Math.max(S.since, (S.xsince || {})[s.st] || 0)) { S.done[s.id] = "old"; continue; }   // 켜기·설정 바꾸기 전 신호는 안 들어감
        if (Date.now() - s.due > winOf(s)) { S.done[s.id] = "missed"; await note(sName(s) + " 진입 시각 " + kst(s.due) + "을 놓쳤어요 (그때 봇이 멈춰 있었어요) — 늦게 들어가지 않아요", 1); continue; }
        await enter(s); } }
    await heartbeat();
    W.chk = Date.now(); saveSt();
  } catch (e) { await errOnce(e.message.slice(0, 40), "확인 중 오류 — " + e.message); }
  finally { BUSY = false; } }
// ---------- 💵 포지션 정리 뒤 그 포지션의 손익 (직접 정리·OKX 앱·손절·익절·강제청산 모두) ----------
//  OKX '종료된 포지션' 기록을 30초마다 보고 새로 정리된 포지션을 텔레그램으로 · 부분 정리는 이번에 정리된 만큼만
//  봇 자동매매 포지션은 자동매매 끝남 메시지(💰/🩸)에서 따로 알려서 여기선 건너뜀
const phVal = h => ({ u:+h.uTime, pnl:+h.realizedPnl || 0, sz:+h.closeTotalPos || 0, fee:+h.fee || 0, gp:+h.pnl || 0, fund:(+h.fundingFee || 0) + (+h.liqPenalty || 0) });
const phKey = h => (h.posId || h.instId) + ":" + (h.cTime || "");      // posId는 같은 코인·방향이면 계속 같아서, 포지션을 연 시각(cTime)까지 붙여야 하나하나 구분돼요
function phRec(h) { (S.phPos = S.phPos || {})[phKey(h)] = phVal(h); }
const pNum = x => String(+(+x).toPrecision(6));
const sg2 = x => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(2);
async function closeWatch() {
  if (!C.key || !C.tg || !C.tg.chat) return; let rows; try { rows = await priv("GET", "/api/v5/account/positions-history?instType=SWAP&limit=20"); } catch (e) { return; }
  let first = false; if (!S.phStart) { S.phStart = Date.now(); S.phPos = {}; first = true; }      // 이 기능을 켠 뒤 정리된 것만 알림 (그 전 기록은 조용히 표시만)
  const R = S.phPos = S.phPos || {}; let sent = 0;
  for (const h of rows.slice().reverse()) { const k = phKey(h), pv = R[k], v = phVal(h); if (pv && pv.u === v.u) continue;
    const auto = (S.gpos && S.gpos[h.instId]) || aL(h.instId, h.direction).length || (S.pos && h.instId === INST && v.u >= S.pos.at - 60e3);
    if (auto) continue;                                                    // 자동매매 쪽이 끝남 메시지에서 알림
    if (v.u <= ((S.aend || {})[h.instId + "|" + h.direction] || 0) + 4000) { R[k] = v; continue; }      // 흡수 거래가 끝날 때까지의 기록은 이미 알렸음
    R[k] = v; if (first || v.u < S.phStart || Date.now() - v.u > 2 * 864e5 || sent >= 5) continue;   // 켜기 전 기록·오래된 기록은 표시만 · 한 번에 최대 5개
    const d = { pnl:v.pnl - (pv ? pv.pnl : 0), sz:v.sz - (pv ? pv.sz : 0), fee:v.fee - (pv ? pv.fee : 0), gp:v.gp - (pv ? pv.gp : 0), fund:v.fund - (pv ? pv.fund : 0) };
    if (!(d.sz > 0) && Math.abs(d.pnl) < 1e-9) continue;
    let mg = 0; try { const ii = await gInfo(h.instId); mg = +h.openAvgPx * (d.sz > 0 ? d.sz : v.sz) * ii.ct / Math.max(1, +h.lever || 1); } catch (e) {}
    const lg = h.direction === "long", liq = h.type === "3" || h.type === "4", part = h.type === "1" || h.type === "4"; sent++;
    await tg((liq ? "⚠️ [강제청산]" : d.pnl >= 0 ? "💵 [정리 손익]" : "💸 [정리 손익]") + " " + h.instId.replace("-USDT-SWAP", "") + " " + (lg ? "롱" : "숏") + " " + (h.lever || "") + "x " + (h.mgnMode === "cross" ? "교차" : "격리") +
      " · " + (part ? "부분 " : pv ? "남은 " : "전량 ") + pNum(d.sz > 0 ? d.sz : v.sz) + "계약" +
      "\n진입 " + pNum(h.openAvgPx) + " → 정리 " + pNum(h.closeAvgPx) +
      "\n순수익 " + sg2(d.pnl) + " USDT" + (mg > 0 ? " (증거금 대비 " + (d.pnl >= 0 ? "+" : "−") + Math.abs(d.pnl / mg * 100).toFixed(1) + "%)" : "") +
      "\n가격 손익 " + sg2(d.gp) + " · 수수료 " + sg2(d.fee) + " · 펀딩비 " + sg2(d.fund) + (pv ? "\n이 포지션 누적 순수익 " + sg2(v.pnl) + " USDT" : "")); }
  const ks = Object.keys(R); if (ks.length > 300) ks.sort((a, b) => R[a].u - R[b].u).slice(0, ks.length - 200).forEach(k => delete R[k]);
  saveSt(); }
async function heartbeat() { const d = new Date(Date.now() + 9 * 36e5), day = d.toISOString().slice(0, 10);
  if (d.getUTCHours() === (+C.hb || 9) && S.hbDay !== day) { S.hbDay = day; saveSt(); await tg(await statusText()); } }

// ---------- 상태 글 ----------
function sigLine(s) { const st = S.done[s.id];
  const tx = s.bad ? "무효 — " + s.bad : s.skip ? s.skip : !s.ready ? "진입 예정 " + kst(s.due) : ({ sent:"진입함", skip:"건너뜀", missed:"놓침", old:"켜기 전 신호", alerted:"알림 보냄", fail:"주문 실패", sending:"주문 중", asked:"확인 기다림", passed:"패스", expired:"시간 지남", weak:"약한 신호라 건너뜀" }[st] || "지남");
  return "  " + (s.lg ? "롱" : "숏") + (s.tag ? " " + s.tag : "") + " " + kst(s.tSig + (s.ms || (s.st === "pat" ? M15 : H4))) + " · 손절 " + px1(s.sl) + " — " + tx; }
async function statusText() {
  const L = ["📊 단타 자동 주문 상태 (" + kst(Date.now()) + ")",
    "모드: " + ({ off:"꺼짐", alert:"알림만", confirm:"확인 후 진입", live:"자동 주문" }[C.mode] || C.mode) + " · " + (C.demo ? "모의투자" : "실거래") + " 키",
    "전략: " + ["bnf", "pat"].map(st => NM[st] + " " + (C.on[st] ? lev(st) + "배 · " + clampD(C.dly[st]) + "봉 뒤" : "꺼짐")).join(" / ") +
      ["patx", "fab"].filter(st => C.on[st]).map(st => " / " + NM[st] + " " + TFKO[C.xo[st].tf] + " " + lev(st) + "배 · " + clampD(C.xo[st].dly) + "봉 뒤" + (C.xo[st].tp === "none" ? " · 익절 직접" : "") + (C.xo[st].rvi !== "off" ? " · RVI 필터" : "") + (C.xo[st].adx ? " · ADX 필터" : "")).join("")];
  if (C.key) { try { await syncTime(); L.push("Trading 가용: " + (await avail()).toFixed(2) + " USDT"); } catch (e) { L.push("잔고 확인 실패 — " + e.message); } }
  { const G2 = C.guard || GUARDDEF, g = S.guard || {};
    L.push("🛑 안전장치: 연속 손절 " + (G2.on ? G2.n + "번(지금 " + (g.streak || 0) + "번) → " + (G2.scope === "st" ? "그 전략만 끔" : "전체 멈춤") : "끔") + " · 손실 " + (G2.lossOn ? G2.loss + "%" + (g.dd != null ? "(지금 " + g.dd.toFixed(1) + "%)" : "") + " → 멈춤" : "끔"));
    if (g.tripped && C.mode === "off") L.push("   멈춤: " + kst(g.tripped.at) + " " + g.tripped.why);
    Object.entries(g.re || {}).filter(([k, r]) => r.at).forEach(([k, r]) => L.push("   ⏰ " + (k === "all" ? "자동매매" : NM[k] || "이격") + " 자동 재시작 " + kst(r.at) + " (" + r.cnt + "번째 멈춤)")); }
  if (S.pos) { const A = S.pos; L.push("자동 포지션: " + (SHORT[A.st] || A.st) + " " + (A.lg ? "롱 " : "숏 ") + A.sz + "계약 " + A.lev + "배 · 손절 " + px1(A.sl) + " · 익절 " + (A.noTp ? "직접 정리" : A.tp ? px1(A.tp) : "거는 중") + " · " + kst(A.at) + " 진입"); }
  else L.push("자동 포지션: 없음");
  if (!W.b4.length) { try { await loadBars(true); } catch (e) {} }
  const b = bnfDir(Date.now()); L.push("BNF 방향(7일): " + (b ? (b.side > 0 ? "롱 " : "숏 ") + kst(b.t) + " → 패트릭 " + (b.side > 0 ? "숏" : "롱") + "만" : "없음 → 패트릭 안 함"));
  if (C.on.bnf) { L.push("4시간 BNF 신호(10일):"); W.sig.slice(0, 3).forEach(s => L.push(sigLine(s))); if (!W.sig.length) L.push("  없음"); }
  if (C.on.pat) { const ps = W.psig.filter(s => !s.skip).slice(0, 3); L.push("패트릭(BNF 반대, 2일):"); ps.forEach(s => L.push(sigLine(s))); if (!ps.length) L.push("  없음"); }
  for (const st of ["patx", "fab"]) if (C.on[st]) { const xs = W.xsig[st].slice(0, 3); L.push(NM[st] + " " + TFKO[C.xo[st].tf] + "(2일):"); xs.forEach(s => L.push(sigLine(s))); if (!xs.length) L.push("  없음"); }
  { const o = W.osc, d = oscDir(o); L.push("4시간 방향: " + (d >= 1 ? "🟢 롱 우위" : d > 0 ? "🟢 롱 쪽(약함)" : d <= -1 ? "🔴 숏 우위" : d < 0 ? "🔴 숏 쪽(약함)" : "-") + " · " + oscTxt(o) + (o && o.adx1 != null ? " · " + (o.adx1 > 20 ? "추세장" : "횡보장") : "")); }
  { const R = LWC.R, A = S.lw, V = R && R.cur; L.push("래리 ★ 4시간: 신호 알림 " + (C.lw.sig ? "켬" : "끔") + " · 자동 진입 " + (C.on.lw ? "켬 (잔고 " + C.lw.size + "% × " + C.lw.lev + "배)" : "끔"));
    if (A) L.push("  자동 포지션 " + (A.lg ? "롱 " : "숏 ") + A.sz + "계약 · 진입 " + px1(A.px) + " · 손절 " + px1(A.sl) + (R ? " · 이격 익절 약 " + px1(A.lg ? R.tgt.up : R.tgt.dn) : ""));
    else if (V) L.push("  지금 신호 " + (V.side > 0 ? "롱★" : "숏★") + " (" + kst(V.t) + ") 진입 " + px1(V.e) + " · 손절 " + px1(V.sl) + " · 이격 익절 약 " + px1(V.side > 0 ? R.tgt.up : R.tgt.dn)); }
  gStatusLines().forEach(x => L.push(x));
  if (S.log.length) { L.push("최근 기록:"); S.log.slice(0, 3).forEach(l => L.push("  " + kst(l.at) + " " + l.t)); }
  return L.join("\n"); }

async function statusEn() {
  const L = ["Danta auto-trader status (KST " + kst(Date.now()) + ")", "Mode: " + C.mode + " · " + (C.demo ? "DEMO" : "REAL") + " key", "Strategies: 4H BNF " + (C.on.bnf ? lev("bnf") + "x" : "off") + " / 15m Patrick " + (C.on.pat ? lev("pat") + "x" : "off"),
    "Telegram: " + (C.tg.token && C.tg.chat ? "connected" : "not set")];
  if (C.key) { try { L.push("Trading available: " + (await avail()).toFixed(2) + " USDT"); } catch (e) { L.push("Balance check failed - " + errEn(e.message)); } }
  { const G2 = C.guard || GUARDDEF, g = S.guard || {};
    L.push("Safety stop: " + (G2.on ? G2.n + " losses in a row (now " + (g.streak || 0) + ")" : "streak off") + " / " + (G2.lossOn ? "loss " + G2.loss + "%" + (g.dd != null ? " (now " + g.dd.toFixed(1) + "%)" : "") : "loss off") + (g.tripped && C.mode === "off" ? " - STOPPED " + kst(g.tripped.at) : "")); }
  L.push("Auto position: " + (S.pos ? (S.pos.st + " " + (S.pos.lg ? "long " : "short ") + S.pos.sz + " @" + S.pos.lev + "x, SL " + px1(S.pos.sl) + ", TP " + (S.pos.tp ? px1(S.pos.tp) : "-")) : "none"));
  try { if (!W.b4.length) await loadBars(true); } catch (e) {}
  const b = bnfDir(Date.now()); L.push("BNF direction (7d): " + (b ? (b.side > 0 ? "BUY " : "SELL ") + kst(b.t) + " -> Patrick " + (b.side > 0 ? "SELL" : "BUY") + " only" : "none"));
  const ln = s => "  " + (s.lg ? "BUY " : "SELL ") + kst(s.tSig + (s.st === "pat" ? M15 : H4)) + " SL " + px1(s.sl) + " - " + (s.bad ? "invalid" : s.skip ? "not taken" : !s.ready ? "entry at " + kst(s.due) : (S.done[s.id] || "past"));
  if (C.on.bnf) { L.push("4H BNF signals (10d):"); W.sig.slice(0, 3).forEach(s => L.push(ln(s))); if (!W.sig.length) L.push("  none"); }
  L.push("Details and history in Korean: Telegram /status"); return L.join("\n"); }
// ---------- 텔레그램 명령 (/상태 /끔 /알림 /자동) ----------
let TGB = false;
async function tgPoll() { if (!C.tg.token || !C.tg.chat || TGB) return; TGB = true;
  try { const r = await (await fetch(TG_BASE + "/bot" + C.tg.token + "/getUpdates?timeout=0&offset=" + (S.tgOff || 0))).json();
    for (const u of r.result || []) { S.tgOff = u.update_id + 1;
      if (u.callback_query) { const q = u.callback_query; if (!q.message || String(q.message.chat.id) !== String(C.tg.chat)) continue;
        const [a, pid] = String(q.data || "").split(":"); await tgApi("answerCallbackQuery", { callback_query_id:q.id, text:a === "go" ? "진입 처리 중…" : "패스" });
        saveSt(); await decide(pid, a === "go" ? "go" : "no", "텔레그램"); continue; }
      const m = u.message; if (!m || String(m.chat.id) !== String(C.tg.chat)) continue; await tgCmd((m.text || "").trim()); }
    saveSt(); } catch (e) {} finally { TGB = false; } }
async function tgCmd(t) { const c = t.replace(/@\S+/, "").toLowerCase();
  if (/^\/?(status|상태|s)$/.test(c)) return tg(await statusText());
  if (/^\/?(off|끔|stop)$/.test(c)) { C.mode = LASTMODE = "off"; guardResumeCancel(); saveCfg(); return note("텔레그램 명령으로 자동 주문을 껐어요 (자동 재시작 예약도 지움)" + lnMore()); }
  if (/^\/?(alert|알림)$/.test(c)) { guardResumeCancel(); C.mode = LASTMODE = "alert"; S.since = Date.now(); guardReset(); saveCfg(); markOld(); return note("텔레그램 명령으로 알림만 켰어요"); }
  if (/^\/?(confirm|확인)$/.test(c)) { guardResumeCancel(); if (!C.key) return tg("API 키가 없어요 — 서버에서 dantabot web"); C.mode = LASTMODE = "confirm"; S.since = Date.now(); guardReset(); saveCfg(); markOld(); return note("텔레그램 명령으로 '확인 후 진입'을 켰어요 — 신호가 오면 [✅ 진입] [⏭ 패스] 버튼이 와요"); }
  if (/^\/?(live|자동|on)$/.test(c)) { guardResumeCancel(); if (!C.key) return tg("API 키가 없어요 — 서버에서 dantabot setup"); C.mode = LASTMODE = "live"; S.since = Date.now(); guardReset(); saveCfg(); markOld(); return note("텔레그램 명령으로 자동 주문을 켰어요 · " + ["bnf", "pat"].filter(s => C.on[s]).map(s => NM[s] + " " + lev(s) + "배").join(" + ") + " · " + (C.demo ? "모의투자" : "실거래")); }
  let m;
  if ((m = /^\/?(승인|approve)\s+(\d{6})$/.exec(c))) { const n = approve(m[2]); return n ? note("✅ 기기 '" + n + "' 연결 승인했어요 (차트에서 곧 연결돼요)") : tg("그 코드의 연결 요청이 없거나 5분이 지났어요"); }
  if (/^\/?(이격|gap)$/.test(c)) return tg(gStatusLines().join("\n") + "\n" + (S.gsig || []).slice(0, 5).map(x => "  " + kst(x.at) + " " + x.tf + " " + x.inst + " " + x.gap + "% " + (x.act || "")).join("\n"));
  if (/^\/?(이격끔|gapoff)$/.test(c)) { C.on.gap = false; saveCfg(); return note("텔레그램 명령으로 이격 전략을 껐어요 (열린 포지션은 계속 관리)"); }
  if (/^\/?(이격켬|gapon)$/.test(c)) { C.on.gap = true; saveCfg(); return note("텔레그램 명령으로 이격 전략을 켰어요 · " + gStatusLines()[0]); }
  if (/^\/?(기기|devices)$/.test(c)) { const L = Object.entries(C.dev || {}); return tg(L.length ? "연결된 기기:\n" + L.map(([h, v], i) => (i + 1) + ". " + v.name + " (" + kst(v.at) + " 승인)").join("\n") + "\n끊으려면: /끊기 번호" : "연결된 기기가 없어요"); }
  if ((m = /^\/?(끊기|revoke)\s+(\d+)$/.exec(c))) { const L = Object.keys(C.dev || {}), h = L[+m[2] - 1]; if (!h) return tg("그 번호의 기기가 없어요 (/기기 로 확인)"); const n = C.dev[h].name; delete C.dev[h]; saveCfg(); return note("기기 '" + n + "' 연결을 끊었어요"); }
  if (/^\/?(선|lines)$/.test(c)) return tg(await lnList());
  if (/^\/?(선끔|linesoff)$/.test(c)) return lnAllOff("텔레그램 명령");
  if (/^\/?(흡수|absorb)$/.test(c)) return tg((await absText()) + "\n\n" + abxLine());
  if (/^\/?(흡수진입끔|absorbtradeoff)$/.test(c)) { C.on.abs = false; saveCfg(); return note("텔레그램 명령으로 흡수 자동 진입을 껐어요 (열린 포지션의 손절·익절은 계속 관리)"); }
  if (/^\/?(흡수끔|absorboff)$/.test(c)) { C.absrec = false; saveCfg(); absStop(); return note("텔레그램 명령으로 흡수 24시간 기록을 껐어요 (이미 적은 기록은 남아 있어요)" + (C.on.abs ? " · ⚠ 흡수 자동 진입도 신호를 못 받아서 멈춰요" : " · 매매와 상관없어요")); }
  if (/^\/?(흡수켬|absorbon)$/.test(c)) { C.absrec = true; saveCfg(); ABSR.fails = 0; absStart(); return note("텔레그램 명령으로 흡수 24시간 기록을 켰어요"); }
  return tg("명령: /상태  /끔  /알림  /확인  /자동  /이격  /이격켬  /이격끔  /선  /선끔  /흡수  /흡수진입끔  /기기  /끊기 번호\n(영어도 돼요: /status /off /alert /live /gap /lines /linesoff /absorb /devices)"); }
// ====================================================================
// 📐 선 알림·선 주문 — 차트에 그린 추세선·채널·피보나치에 가격이 닿거나 넘으면 알림·진입·손절
//  · 선은 (시각, 가격) 두 점 → 지금 시각의 선 가격을 계산해서 실시간 시세(0.1초)와 비교
//  · 자동매매 모드와 따로 작동 (직접 켠 선만) · 끄기: 차트의 선 창 또는 텔레그램 /선끔
//  · 안전: 진입은 한 번만(보내기 전에 '보냄'을 저장 → 다시 켜져도 두 번 안 들어감) · 켤 때·선을 옮길 때 이미 조건을 넘어 있으면
//          바로 실행하지 않고, 조건 밖으로 나갔다가 다시 닿을 때 실행 · 손절은 정리될 때까지 다시 시도
// ====================================================================
const LNF = path.join(DIR, "lines.json"), LN = { R:{}, chk:{}, busy:new Set(), px:{}, dirty:false }, LNMAX = 80;
try { const j = JSON.parse(fs.readFileSync(LNF, "utf8")); if (j && j.R) LN.R = j.R; } catch (e) {}
function lnSave() { LN.dirty = false; try { fs.writeFileSync(LNF + ".tmp", JSON.stringify({ v:1, R:LN.R }), { mode:0o600 }); fs.renameSync(LNF + ".tmp", LNF); } catch (e) { out("선 주문 저장 실패 — " + e.message); } }
const lnOn = r => !!(r.al.on || r.en.on || r.st.on), lnTrade = r => !!(r.en.on || r.st.on), lnInst = r => r.sym + "-USDT-SWAP";
const lnCoins = () => [...new Set(Object.values(LN.R).filter(lnOn).map(lnInst))];
const lnAt = (g, t) => g.t2 === g.t1 ? g.p1 : g.p1 + (g.p2 - g.p1) * (t - g.t1) / (g.t2 - g.t1);
const lnP = x => { x = +x; return x >= 1000 ? x.toFixed(1) : x >= 1 ? x.toFixed(4) : x.toPrecision(5); };
const lnKo = s => s === "long" ? "롱" : "숏";
function lnEnTxt(E) { return (E.when === "break" ? "선을 " + E.pct + "% " + (E.side === "long" ? "위로" : "아래로") + " 넘으면 " : "닿으면 ") + lnKo(E.side) + " " + (E.when === "break" || E.type === "market" ? "시장가" : "지정가") + " 진입 (" + E.lev + "배 · 증거금 " + E.mg + (E.unit === "pct" ? "%" : " USDT") + (E.tp ? " · 익절 " + E.tp + "%" : "") + (E.sl ? " · 손절 " + E.sl + "%" : " · 거래소 손절 없음") + ")"; }
function lnStTxt(S) { return (S.when === "away" ? "선에서 " + S.pct + "% " + (S.side === "long" ? "아래로" : "위로") + " 벗어나면 " : "닿으면 ") + lnKo(S.side) + " 전부 손절"; }
const lnTxt = r => r.sym + " " + r.nm + " · " + [r.al.on ? "알림" + (r.al.rep ? "(닿을 때마다)" : "") : "", r.en.on ? lnEnTxt(r.en) : "", r.st.on ? lnStTxt(r.st) : ""].filter(Boolean).join(" · ");
const lnMore = () => { const n = Object.values(LN.R).filter(lnTrade).length; return n ? "\n📐 직접 켠 선 주문 " + n + "개는 따로 켜져 있어요 — 모두 끄려면 /선끔" : ""; };

// ---------- 받은 값 확인 (이상하면 저장하지 않고 이유를 알려 줌) ----------
function lnGeo(g) { const o = {}; for (const k of ["t1", "p1", "t2", "p2"]) { o[k] = +g[k]; if (!Number.isFinite(o[k])) throw new Error("선 위치가 이상해요"); } if (!(o.p1 > 0) || !(o.p2 > 0)) throw new Error("선 가격이 이상해요");
  for (const k of ["from", "to"]) { o[k] = g[k] == null ? null : +g[k]; if (o[k] != null && !Number.isFinite(o[k])) throw new Error("선 기간이 이상해요"); } return o; }
function lnClean(x) {
  if (!x || typeof x !== "object") throw new Error("값이 비어 있어요"); const id = String(x.id || ""), sym = String(x.sym || "").toUpperCase(); if (!/^[A-Za-z0-9_|.\-]{3,60}$/.test(id)) throw new Error("선 번호가 이상해요"); if (!/^[A-Z0-9]{1,12}$/.test(sym)) throw new Error("코인이 이상해요");
  const num = (v, a, b, nm) => { v = +v; if (!(v >= a && v <= b)) throw new Error(nm + "은(는) " + a + "~" + b + " 사이여야 해요"); return v; }, side = s => { if (s !== "long" && s !== "short") throw new Error("롱·숏을 골라 주세요"); return s; };
  const A = x.al || {}, E = x.en || {}, S1 = x.st || {}, r = { id, sym, did:String(x.did || "").slice(0, 40), k:String(x.k || "").slice(0, 20), nm:String(x.nm || "선").replace(/[<>&"]/g, "").slice(0, 40), g:lnGeo(x.g || {}), al:{ on:!!A.on, rep:!!A.rep }, en:{ on:!!E.on }, st:{ on:!!S1.on }, s:{}, done:{}, at:Date.now() };
  if (r.en.on) { Object.assign(r.en, { side:side(E.side), when:E.when === "break" ? "break" : "touch", type:E.type === "limit" ? "limit" : "market", lev:Math.round(num(E.lev, 1, 125, "배율")), unit:E.unit === "usdt" ? "usdt" : "pct", tp:+E.tp > 0 ? num(E.tp, 0.05, 100, "익절") : 0, sl:+E.sl > 0 ? num(E.sl, 0.05, 90, "손절") : 0 });
    r.en.mg = r.en.unit === "pct" ? num(E.mg, 1, 100, "증거금 %") : num(E.mg, 0.1, 1e6, "증거금"); r.en.pct = r.en.when === "break" ? num(E.pct, 0.01, 20, "넘는 폭 %") : 0; if (r.en.when === "break") r.en.type = "market"; }
  if (r.st.on) { Object.assign(r.st, { side:side(S1.side), when:S1.when === "away" ? "away" : "touch" }); r.st.pct = r.st.when === "away" ? num(S1.pct, 0.01, 50, "벗어나는 폭 %") : 0; }
  if (r.en.on && r.st.on && r.en.side === r.st.side && r.en.when === "touch" && r.st.when === "touch") throw new Error("같은 선에서 '닿으면 진입'과 '닿으면 손절'을 같이 켜면 들어가자마자 정리돼요 — 손절은 '몇 % 벗어나면'으로 바꿔 주세요");
  if ((r.en.on || r.st.on) && !C.key) throw new Error("서버에 OKX 키가 없어서 주문은 켤 수 없어요 (알림은 돼요)");
  if (r.g.to != null && r.g.to < Date.now()) throw new Error("이미 끝난 선이에요 — '오른쪽으로 계속 연장'을 켜 주세요"); return r; }

// ---------- 가격 확인 ----------
const LNEPS = 0.0001, LNAWAY = 0.0005;                    // 닿음: 선과 0.01% 안 · 준비: 선에서 0.05% 떨어졌을 때
// 닿음 판정: 선 위·아래 어느 쪽에 있었는지 기억 → 선에 붙거나 반대쪽으로 넘어가면 닿은 것
function lnTouch(s, px, L) { const d = px / L - 1, side = d > 0 ? 1 : -1; if (!s.a) { if (Math.abs(d) >= LNAWAY) s.a = side; return false; } return Math.abs(d) <= LNEPS || side !== s.a; }
// 넘음 판정: 조건 밖에 있던 적이 있어야(arm) 넘었을 때 실행
function lnOver(s, cond) { if (!s.a) { if (!cond) s.a = 1; return false; } return cond; }
function lnFast(inst, p) { const now = Date.now(); if (!(p > 0) || now - (LN.chk[inst] || 0) < 100) return; LN.chk[inst] = now; try { lnCheck(inst, p, now); } catch (e) { errOnce("ln" + inst, "선 확인 중 오류 — " + e.message); } }
const lnSay = (t, bad) => { note(t, bad).catch(() => {}); };                    // 텔레그램을 기다리지 않음 (느려도 손절이 늦지 않게)
function lnCheck(inst, px, now) {
  for (const r of Object.values(LN.R)) { if (!lnOn(r) || lnInst(r) !== inst || LN.busy.has(r.id)) continue; const g = r.g;
    if (g.from != null && now < g.from) continue;
    if (g.to != null && now > g.to) { const t = lnTxt(r), tr = lnTrade(r); r.al.on = r.en.on = r.st.on = false; r.done.end = { at:now }; lnSave(); lnSay("📐 선이 끝나는 시각이 지나서 껐어요 — " + t + (tr ? "\n계속 쓰려면 차트에서 선을 '오른쪽으로 계속 연장'으로 다시 켜 주세요" : ""), tr); continue; }
    const L = lnAt(g, now); if (!(L > 0)) continue; const s = r.s, gap = s.seen && now - s.seen > 60e3; s.seen = now; LN.dirty = true;       // gap: 봇이 1분 넘게 못 보다가 다시 봄
    const S = s.st = s.st || {}, E = s.en = s.en || {}, A = s.al = s.al || {}, on3 = [r.st.on, r.en.on, r.al.on];
    if (on3[0]) { const q = r.st, k = q.pct / 100, lg = q.side === "long", cond = lg ? px <= L * (1 - k) : px >= L * (1 + k); if (!S.a && cond && !S.w && !(r.en.on && r.en.side === q.side)) { S.w = 1; lnSay("📐 " + r.sym + " " + r.nm + " — 지금 가격 " + lnP(px) + "이 이미 " + lnKo(q.side) + " 손절 자리를 넘어 있어서 바로 정리하지 않았어요 · 안쪽으로 돌아왔다가 다시 닿으면 손절해요", 1); }
      if (lnOver(S, cond) && !(S.wait > now)) { LN.busy.add(r.id); lnStop(r, px, L).finally(() => LN.busy.delete(r.id)); } }
    if (on3[1]) { const q = r.en, k = q.pct / 100, hit = q.when === "break" ? lnOver(E, q.side === "long" ? px >= L * (1 + k) : px <= L * (1 - k)) : lnTouch(E, px, L);
      if (hit) { const off = q.when === "touch" ? Math.abs(px / L - 1) : 0;
        if (gap || off > 0.005) { E.a = 0; lnSay("📐 " + r.sym + " " + r.nm + " — " + (gap ? "봇이 잠깐 멈춘 사이 가격이 선을 지나가서" : "가격이 선을 한 번에 " + (off * 100).toFixed(2) + "% 지나쳐서") + " 진입하지 않았어요 (지금 " + lnP(px) + " · 선 " + lnP(L) + ") · 선은 켜져 있고 다시 닿으면 들어가요", 1); }
        else { q.on = false; r.done.en = { at:now, px, L, st:"보내는 중", cid:"lnE" + now.toString(36) }; lnSave(); LN.busy.add(r.id); gSerial(() => lnEnter(r, px, L)).finally(() => LN.busy.delete(r.id)); } } }
    if (on3[2] && lnTouch(A, px, L) && !(A.wait > now)) { A.a = 0; if (r.al.rep) A.wait = now + 60e3; else r.al.on = false; r.done.al = { at:now, px, L }; lnSave();
      lnSay("🔔 [선 알림] " + r.sym + " " + r.nm + "에 닿았어요\n가격 " + lnP(px) + " · 선 " + lnP(L) + (gap ? " (봇이 잠깐 멈춘 사이 지나감)" : "") + (r.al.rep ? "" : " · 이 알림은 꺼졌어요")); } } }
// 실시간 시세가 끊겼을 때 5초마다 직접 물어봄 + 상태 저장
async function lnPoll() { try { if (lnCoins().length || Object.keys(S.apos || {}).length || C.on.abs) gWsSync(); const L = lnCoins().filter(i => !gWsFresh(i)); for (const i of L) { try { const p = +(await pub("/api/v5/market/ticker?instId=" + i))[0].last; if (p > 0) { LN.chk[i] = 0; lnFast(i, p); } } catch (e) {} } if (LN.dirty && Date.now() - (LN.sv || 0) > 20e3) { LN.sv = Date.now(); lnSave(); } } catch (e) {} }

// ---------- 진입 (한 번만) ----------
async function lnFind(inst, cid) { for (let i = 0; i < 3; i++) { try { const o = (await priv("GET", "/api/v5/trade/order?instId=" + inst + "&clOrdId=" + cid))[0]; if (o) return o; } catch (e) {} await sleep(700); } return null; }
async function lnEnter(r, px, L) {
  const E = r.en, D = r.done.en, inst = lnInst(r), lg = E.side === "long", nm = r.sym + " " + r.nm; let sent = false;
  try {
    const A = await acct(true), lsm = A.posMode === "long_short_mode"; if (A.acctLv === "1") throw new Error("현물 전용 계정 모드라 선물 주문이 안 돼요"); const ii = await gInfo(inst);
    const pos = (await priv("GET", "/api/v5/account/positions?instId=" + inst)).filter(p => p.instId === inst && +p.pos !== 0), isL = p => lsm ? p.posSide === "long" : +p.pos > 0;
    if (!lsm && pos.some(p => isL(p) !== lg)) throw new Error("단방향 모드라 반대 포지션이 있으면 들어가지 않아요");
    const now2 = gWsFresh(inst) ? GWS.px[inst] : px, far = (now2 / L - 1) * 100 * (E.when === "break" ? (lg ? 1 : -1) : 1); if (E.when === "break" ? far > E.pct + 1 || far < 0 : Math.abs(far) > 1) throw new Error("보내려는 사이 가격이 선에서 " + Math.abs(far).toFixed(2) + "% 떨어져서 들어가지 않았어요"); px = now2;
    const same = pos.find(p => isL(p) === lg && p.mgnMode === "cross"), any = same || pos.find(p => p.mgnMode === "cross"), want = Math.min(E.lev, ii.maxLev || E.lev), lv = any ? Math.max(1, +any.lever || want) : (await crossLev(inst, want)).lv, lz = Math.min(lv, want);      // 이미 이 코인 교차 포지션이 있으면(롱·숏이 배율을 같이 씀) 배율은 건드리지 않음
    const av = await avail(), mg = Math.min(E.unit === "pct" ? av * E.mg / 100 : E.mg, av / (1 + lz * 0.0015)); if (E.unit === "usdt" && E.mg > av * 1.0001) throw new Error("증거금이 모자라요 (정한 값 " + E.mg + " · 쓸 수 있는 돈 " + av.toFixed(2) + " USDT)");
    const lim = E.when === "touch" && E.type === "limit", ref = lim ? L : px, f = x => fTick(rTick(x, ii.tick), ii.tick), sz = +(Math.floor(mg * lz / (ref * ii.ct) / ii.lot + 1e-9) * ii.lot).toFixed(6);
    if (!(sz >= ii.min)) throw new Error("증거금이 적어서 최소 주문 " + ii.min + "계약이 안 돼요 (" + mg.toFixed(2) + " USDT × " + lz + "배)");
    const b = { instId:inst, tdMode:AMGN, side:lg ? "buy" : "sell", ordType:lim ? "limit" : "market", sz:String(sz), clOrdId:D.cid }; if (lim) b.px = f(L); if (lsm) b.posSide = E.side; const q = lg ? 1 : -1;
    if (E.tp || E.sl) { const at = {}; if (E.tp) Object.assign(at, { tpTriggerPx:f(ref * (1 + q * E.tp / 100)), tpOrdPx:"-1", tpTriggerPxType:"last" }); if (E.sl) Object.assign(at, { slTriggerPx:f(ref * (1 - q * E.sl / 100)), slOrdPx:"-1", slTriggerPxType:"last" }); b.attachAlgoOrds = [at]; }
    try { await priv("POST", "/api/v5/trade/order", b); sent = true; } catch (e) { const o = await lnFind(inst, D.cid); if (!o || o.state === "canceled") throw e; sent = true; }      // 응답을 못 받았어도 주문이 들어갔는지 번호로 확인
    elogAdd({ cid:D.cid, at:Date.now(), inst:r.sym, st:"line", tf:"", side:E.side, px, why:"선 주문 · " + r.nm + " · " + (E.when === "break" ? "선(" + lnP(L) + ")을 " + E.pct + "% 넘음" : "선(" + lnP(L) + ")에 닿음") + " · " + lv + "배 교차" + (E.sl ? " · 손절 " + E.sl + "%" : "") + (E.tp ? " · 익절 " + E.tp + "%" : "") });
    D.st = lim ? "지정가 걸림" : "진입"; D.sz = sz; lnSave(); await sleep(1200); const o = await lnFind(inst, D.cid), fill = o && +o.accFillSz > 0; if (o && fill) { D.avg = +o.avgPx || px; if (lim) D.st = o.state === "filled" ? "진입" : "일부 체결"; lnSave(); }
    const at = b.attachAlgoOrds && b.attachAlgoOrds[0] || {};
    await note("🚀 [선 진입] " + (lg ? "🟢 롱" : "🔴 숏") + " " + nm + "\n" + (E.when === "break" ? "선 " + lnP(L) + "을(를) " + E.pct + "% 넘어서 추격" : "선 " + lnP(L) + "에 닿음") + " → " + sz + "계약 " + (lim ? "지정가 " + b.px + (fill ? (o.state === "filled" ? " 체결" : " 일부 체결") : " 걸어 둠 (안 잡히면 대기 주문에 남아요)") : "시장가" + (D.avg ? " " + lnP(D.avg) : "")) + " · " + lv + "배 교차" + (same ? " (있던 포지션에 추가)" : "") +
      (at.slTriggerPx ? " · 손절 " + at.slTriggerPx : " · 거래소 손절 없음") + (at.tpTriggerPx ? " · 익절 " + at.tpTriggerPx : "") + (C.demo ? " · 모의투자" : ""));
  } catch (e) { if (sent) { await note("📐 " + nm + " 진입 뒤 확인 중 오류 — " + e.message, 1); return; } D.st = "실패"; D.why = e.message; lnSave(); await note("📐 " + nm + " 선 진입 실패 — " + e.message + "\n이 선의 진입은 꺼졌어요. 다시 쓰려면 차트에서 켜 주세요", 1); } }

// ---------- 손절: 그 방향 포지션을 전부 시장가로 정리, 없어질 때까지 다시 시도 ----------
async function lnStop(r, px, L) {
  const q = r.st, inst = lnInst(r), S = r.s.st, nm = r.sym + " " + r.nm, find = async () => { const lsm = (await acct()).posMode === "long_short_mode"; return { lsm, L:(await priv("GET", "/api/v5/account/positions?instId=" + inst)).filter(p => p.instId === inst && +p.pos !== 0 && (lsm ? p.posSide === q.side : (+p.pos > 0) === (q.side === "long"))) }; };
  let tot = 0, err = "";
  for (let i = 0; i < 5; i++) { try { const { lsm, L:ps } = await find();
      if (!ps.length) { if (!tot) { S.a = 0; S.w = 1; return; }                          // 정리할 포지션이 없음 → 그대로 두고 다음에 (가격이 안쪽으로 돌아오면 다시 준비)
        q.on = false; r.done.st = { at:Date.now(), px, L, sz:tot }; lnSave(); await note("🩸 [선 손절] " + nm + " · " + lnKo(q.side) + " " + tot + "계약을 시장가로 정리했어요\n가격 " + lnP(px) + " · 선 " + lnP(L) + (q.when === "away" ? " (" + q.pct + "% 벗어남)" : "") + " · 이 손절은 꺼졌어요"); return; }
      if (!tot) tot = +ps.reduce((a, p) => a + Math.abs(+p.pos), 0).toFixed(6);
      for (const p of ps) { const b = { instId:inst, mgnMode:p.mgnMode, autoCxl:true, clOrdId:"lnS" + Date.now().toString(36) + i }; if (lsm) b.posSide = p.posSide; await priv("POST", "/api/v5/trade/close-position", b); } }
    catch (e) { err = e.message; } await sleep(1200); }
  S.wait = Date.now() + 10e3; await errOnce("lnst" + r.id, "📐 " + nm + " 선 손절이 안 됐어요 — " + (err || "포지션이 남아 있어요") + " · 10초마다 계속 시도해요. OKX 앱에서도 확인해 주세요"); }

// ---------- 차트에서 켜고 끄기 ----------
const lnOut = () => ({ now:Date.now(), rules:Object.values(LN.R) });
async function lnApi(d, dev) {
  if (d.op === "set") { const r = lnClean(d.rule), old = LN.R[r.id]; if (LN.busy.has(r.id)) throw new Error("지금 이 선 주문을 처리하고 있어요 — 잠시 뒤에 다시 해 주세요"); if (!old && Object.keys(LN.R).length >= LNMAX) { const x = Object.values(LN.R).filter(q => !lnOn(q)).sort((a, b) => a.at - b.at)[0]; if (!x) throw new Error("선은 " + LNMAX + "개까지 켤 수 있어요"); delete LN.R[x.id]; }
    if (!lnOn(r)) { delete LN.R[r.id]; lnSave(); if (old && lnTrade(old)) await note("📐 선 주문 끔 (" + dev + ") — " + lnTxt(old)); return lnOut(); }
    await gInfo(lnInst(r)); if (old) { r.done = old.done || {}; if (r.en.on) delete r.done.en; if (r.st.on) delete r.done.st; if (r.al.on) delete r.done.al; delete r.done.end; } LN.R[r.id] = r; lnSave(); gWsSync(); const L = lnAt(r.g, Date.now());
    if (lnTrade(r)) await note("📐 선 주문 켬 (" + dev + ") — " + lnTxt(r) + "\n지금 선 가격 " + lnP(L) + (C.mode === "off" ? " · 자동매매는 멈춰 있지만 이 선은 작동해요" : "") + (C.demo ? " · 모의투자" : "")); return lnOut(); }
  if (d.op === "geo") { for (const x of (d.items || []).slice(0, LNMAX)) { const r = LN.R[x.id]; if (!r) continue; r.g = lnGeo(x.g || {}); if (typeof x.nm === "string") r.nm = x.nm.replace(/[<>&"]/g, "").slice(0, 40); r.s = {}; } lnSave(); return lnOut(); }       // 선을 옮김 → 처음부터 다시 준비 (옮기자마자 실행되지 않게)
  if (d.op === "del") { const ids = (d.ids || []).slice(0, LNMAX * 2).map(String), gone = Object.values(LN.R).filter(r => ids.includes(r.id) || ids.includes(r.did)); gone.forEach(r => delete LN.R[r.id]); if (gone.length) lnSave(); const T = gone.filter(lnTrade); if (T.length) await note("📐 선 주문 끔 (" + dev + ") — " + T.map(lnTxt).join("\n")); return lnOut(); }
  if (d.op === "off") { await lnAllOff("차트(" + dev + ")"); return lnOut(); }
  throw new Error("모르는 요청이에요"); }
async function lnAllOff(by) { const L = Object.values(LN.R).filter(lnOn); L.forEach(r => { r.al.on = r.en.on = r.st.on = false; }); lnSave(); await note(L.length ? "📐 " + by + " — 선 알림·주문 " + L.length + "개를 모두 껐어요" : "📐 켜 둔 선이 없어요"); }
async function lnList() { const L = Object.values(LN.R).filter(lnOn), now = Date.now(); return L.length ? "📐 켜 둔 선 " + L.length + "개\n" + L.map((r, i) => (i + 1) + ". " + lnTxt(r) + "\n   지금 선 " + lnP(lnAt(r.g, now)) + (LN.R[r.id] && GWS.px[lnInst(r)] ? " · 가격 " + lnP(GWS.px[lnInst(r)]) : "")).join("\n") + "\n모두 끄려면 /선끔" : "📐 켜 둔 선이 없어요 — 차트에서 선 위의 + 를 눌러 켜요"; }
// 다시 켜졌을 때: 보내는 중에 꺼진 진입은 실제로 들어갔는지 번호로 확인 (다시 보내지는 않음)
async function lnBoot() { for (const r of Object.values(LN.R)) { const D = r.done && r.done.en; if (!D || D.st !== "보내는 중") continue; const o = C.key ? await lnFind(lnInst(r), D.cid) : null; D.st = o ? "진입" : "확인 필요"; lnSave(); await note("📐 " + r.sym + " " + r.nm + " — 진입 주문을 보내는 중에 봇이 다시 켜졌어요 · " + (o ? "주문은 들어갔어요 (" + o.state + ")" : "주문이 안 들어간 것 같아요. OKX 앱에서 확인해 주세요 (다시 보내지 않았어요)"), 1); } }

// ====================================================================
// 🧲 흡수 역추세 자동 진입 — 흡수가 뜨면 반대로 (▼흡수 = 위에서 매수를 받아먹음 → 숏 · ▲흡수 → 롱)
//  · 신호: 흡수 기록 프로그램(absrec.js)이 봉이 끝나자마자 보내 줌 (차트 태그와 같은 판정)
//  · 익절: step%마다 나눠서 지정가 (0.3 → 0.6 → 0.9%) · 1차가 되면 손절을 본절(BEP, 수수료 포함)로, 그다음부터 한 단계씩 따라 올림
//  · 이미 포지션이 있어도 증거금이 남으면 들어감 — 자기 수량만 관리하고 직접 연 것·다른 전략 것은 건드리지 않음 · 자동매매 모드·안전장치를 따름
// ====================================================================
const ABXS = [15, 60, 300], abxTf = s => s === 300 ? "5m" : "1m", abxKo = s => s === 15 ? "15초" : s === 60 ? "1분" : "5분", ABEP = 2 * FT;
const aPosM = () => (S.apos = S.apos || {}), aCoins = () => [...new Set(String(C.abx.coins || "").toUpperCase().split(/[ ,]+/).filter(x => /^[A-Z0-9]{1,12}$/.test(x)))].map(x => x + "-USDT-SWAP");
const AX = {}, ABXW = { busy:false, kick:{}, set:{} };
async function aAdx(inst) { const g = AX[inst], now = Date.now(); if (g && now < g.t + 2 * 36e5 + 3000) return g.v; const B = (await pub("/api/v5/market/candles?instId=" + inst + "&bar=1H&limit=300")).map(rowBar).filter(b => b.done).sort((a, b) => a.t - b.t); if (B.length < 40) throw new Error("1시간봉 부족"); const v = adxA(B); AX[inst] = { t:B[B.length - 1].t, v:v[v.length - 1] }; return AX[inst].v; }
async function aGap(inst, sec, t) { const B = (await pub("/api/v5/market/candles?instId=" + inst + "&bar=" + abxTf(sec) + "&limit=300")).map(rowBar).filter(b => b.t <= t).sort((a, b) => a.t - b.t); if (B.length < 60) throw new Error("봉 부족"); const e = emaA(B.map(b => b.c), 25); return (B[B.length - 1].c / e[e.length - 1] - 1) * 100; }
const aDay = () => { const d = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10); if (!S.aday || S.aday.d !== d) S.aday = { d, n:0 }; return S.aday; };
const abxTxt = o => abxKo(o.sec) + " 판정 " + o.K + "배↑" + (o.loc ? " 신고·신저 자리" : "") + (o.adx ? " · 횡보(1시간 ADX " + o.adxv + " 이하)만" : "") + (o.gap > 0 ? " · 이격 " + o.gap + "%↑만" : "") + " · 익절 " + o.step + "%씩 " + o.n + "번" + (o.n > 1 ? " (1차 뒤 본절" + (o.trail ? ", 한 단계씩 따라감" : "") + ")" : "") + " · 손절 " + (o.slm === "bar" ? "흡수 봉 끝 +" : "") + o.slv + "% · " + o.lev + "배 · 잔고 " + o.size + "% · 동시 " + o.maxPos + " · 하루 " + o.maxDay + "번";
function abxClean(x) { const o = Object.assign({}, C.abx), nm = { lev:"배율", size:"증거금 %", K:"민감도", adxv:"ADX 기준", gap:"이격 %", slv:"손절 %", step:"익절 간격 %", n:"나눠 익절 횟수", maxPos:"동시 개수", maxDay:"하루 횟수" };
  for (const k in ABXR) if (x[k] != null) { const v = +x[k]; if (!(v >= ABXR[k][0] && v <= ABXR[k][1])) throw new Error("흡수 자동 진입 설정을 저장하지 않았어요 — " + nm[k] + "은(는) " + ABXR[k].join("~") + " 사이여야 해요"); o[k] = ["lev", "n", "maxPos", "maxDay"].includes(k) ? Math.round(v) : v; }
  if (ABXS.includes(+x.sec)) o.sec = +x.sec; for (const k of ["loc", "adx", "trail"]) if (typeof x[k] === "boolean") o[k] = x[k]; if (["pct", "bar"].includes(x.slm)) o.slm = x.slm; if (typeof x.coins === "string") o.coins = x.coins.toUpperCase().replace(/[^A-Z0-9 ,]/g, "").slice(0, 200); return o; }

// ---------- 신호 ----------
function aSig(m) { const o = C.abx, a = m.a, inst = m.sym + "-USDT-SWAP"; if (!C.on.abs || C.mode === "off" || m.sec !== o.sec || !Array.isArray(a) || !(a[2] >= o.K) || (o.loc && !a[6]) || !aCoins().includes(inst)) return; const end = a[0] + m.sec * 1000; if (Date.now() - end > 15e3 || end < ((S.xsince || {}).abs || 0)) return;      // 15초 넘게 늦은 신호·켜기 전 신호는 버림
  const side = a[1] > 0 ? "short" : "long", sig = { at:Date.now(), t:end, inst:m.sym, side, k:+a[2].toFixed(1), lvl:a[3], act:"확인 중" }; S.asig = [sig].concat(S.asig || []).slice(0, 20); gSerial(() => aHandle(inst, m.sec, a, side, sig)); }
async function aHandle(inst, sec, a, side, sig) { const o = C.abx, sym = gSym(inst), up = side === "short", say = t => { sig.act = t; saveSt(); };
  try { let v = null; if (o.adx) { v = await aAdx(inst); sig.adx = +v.toFixed(0); if (v > o.adxv) return say("건너뜀: 추세장 (ADX " + v.toFixed(0) + ")"); }
    if (o.gap > 0) { const g = (await aGap(inst, sec, a[0])) * (up ? 1 : -1); sig.gap = +g.toFixed(2); if (g < o.gap) return say("건너뜀: 이격 " + g.toFixed(2) + "% (기준 " + o.gap + "%)"); }
    const head = (up ? "▼흡수 → 🔴 숏" : "▲흡수 → 🟢 롱") + " " + sym + " · 평소의 " + sig.k + "배" + (v != null ? " · ADX " + v.toFixed(0) + " 횡보" : "") + (sig.gap != null ? " · 이격 " + sig.gap + "%" : "");
    if (C.mode === "alert") { say("알림"); return note("🧲 " + head + " 자리 (알림만)"); }
    if (C.mode === "confirm") { say("확인 기다림"); return ask("abs", { inst, sec, a, side, sig }, "🧲 " + head + "\n흡수 역추세 " + sym + " " + (up ? "숏" : "롱") + " · 익절 " + o.step + "%씩 " + o.n + "번 · 손절 " + o.slv + "% · " + o.lev + "배", Math.max(60e3, sec * 1000)); }
    await aEnter(inst, sec, a, side, sig, head);
  } catch (e) { say("실패: " + e.message); await errOnce("abx" + e.message.slice(0, 30), "🧲 흡수 " + sym + " 진입 실패 — " + e.message); } }

// ---------- 진입 ----------
//  이미 포지션이 있어도 증거금이 남으면 들어감 → 거래마다 자기 수량만 따로 관리 (손절·익절·본절 모두 이 거래 수량·이 거래 진입가 기준)
const aL = (inst, side) => Object.values(aPosM()).filter(G => (!inst || G.inst === inst) && (!side || G.side === side)), aDel = G => { const M = aPosM(); for (const k of Object.keys(M)) if (M[k] === G) delete M[k]; };
const aN = x => +(+x).toFixed(8), aRem = G => aN(Math.max(0, G.sz - (G.out || 0))), aKey = (inst, side) => inst + "|" + side, aB = () => (S.abase = S.abase || {});
const aMine = (p, side, lsm) => +p.pos !== 0 && (lsm && p.posSide !== "net" ? p.posSide === side : (+p.pos > 0) === (side === "long"));
async function aEnter(inst, sec, a, side, sig, head, go) { const o = C.abx, up = side === "short", sym = gSym(inst), M = aPosM(), say = t => { sig.act = t; saveSt(); };
  if (aL().length >= o.maxPos) return say("건너뜀: 동시 최대 " + o.maxPos + "개가 다 찼어요"); if (!go && aDay().n >= o.maxDay) return say("건너뜀: 오늘 " + o.maxDay + "번을 다 했어요");
  const A = await acct(), lsm = A.posMode === "long_short_mode"; if (A.acctLv === "1") throw new Error("현물 전용 계정 모드라 선물 주문이 안 돼요");
  const ps = (await priv("GET", "/api/v5/account/positions?instId=" + inst)).filter(p => p.instId === inst && +p.pos !== 0 && p.mgnMode === AMGN), same = ps.find(p => aMine(p, side, lsm));
  if (!lsm && ps.length && !same) return say("건너뜀: 단방향 모드라 반대 포지션이 있으면 못 들어가요");
  if (!go && !same) { const h = await gHold(inst, side, abxTf(sec)); if (h) return say("건너뜀: 방금 정리해서 " + kst(h.until) + "까지 쉼"); }
  const ii = await gInfo(inst), f = x => fTick(rTick(x, ii.tick), ii.tick), px = gWsFresh(inst) ? GWS.px[inst] : +((await pub("/api/v5/market/ticker?instId=" + inst))[0] || {}).last; if (!(px > 0)) throw new Error("현재가를 못 받았어요");
  const want = Math.min(o.lev, ii.maxLev || o.lev), slOf = e => aSlOf(e, up, o, a[9], a[10]), sd = Math.abs(slOf(px) / px - 1);
  if (sd >= (1 / want - 0.005) * 0.9) return say("건너뜀: " + want + "배에서는 손절(" + (sd * 100).toFixed(1) + "%)보다 강제청산이 먼저예요");
  const lv = ps.length && +ps[0].lever > 0 ? +ps[0].lever : (await crossLev(inst, want)).lv;                  // 포지션이 있으면 배율은 안 건드림 (그 포지션 증거금이 바뀌어서) · 크기는 설정 배율 기준
  const lz = Math.min(lv, want), av = await avail(), mg = Math.min(av * o.size / 100, av / (1 + lz * 0.0015)), tot = aN(Math.floor(mg * lz / (px * ii.ct) / ii.lot + 1e-9) * ii.lot);
  if (!(tot >= ii.min)) return say("건너뜀: 남은 증거금이 적어요 (" + mg.toFixed(2) + " USDT × " + lz + "배 < 최소 " + ii.min + "계약)");
  const id = Date.now().toString(36), G = M[id] = { own:1, inst, side, id, at:Date.now(), ph:0, sz:tot, out:0, pnl:0, fee:0, E:px, lev:lv, mg:+(tot * ii.ct * px / lv).toFixed(2), sec, hl:[a[9], a[10]], o:{ step:o.step, n:o.n, trail:o.trail, slm:o.slm, slv:o.slv }, k:0, bad:0, mv:0, parts:[], sl:+f(slOf(px)), slId:null, head, with:same ? Math.abs(+same.pos) : 0 };
  if (!aB()[aKey(inst, side)] || aL(inst, side).length < 2) aB()[aKey(inst, side)] = { q:same ? Math.abs(+same.pos) : 0, at:Date.now() };      // 원래 있던(이 봇의 흡수 거래가 아닌) 수량
  aDay().n++; say("진입 중");      // 보내기 전에 저장 → 중간에 꺼져도 다시 켜져서 이어서 손절을 걺
  const b = { instId:inst, tdMode:AMGN, side:up ? "sell" : "buy", ordType:"market", sz:String(tot), clOrdId:"dae" + id }; if (lsm) b.posSide = side;
  try { await priv("POST", "/api/v5/trade/order", b); } catch (e) { const q = await lnFind(inst, b.clOrdId); if (!q || q.state === "canceled") { aDel(G); aDay().n--; throw e; } }
  elogAdd({ cid:b.clOrdId, id, at:Date.now(), inst:sym, st:"abs", tf:abxTf(sec), side, px, why:"흡수 역추세 · " + abxKo(sec) + " 판정 " + sig.k + "배" + (sig.adx != null ? " · ADX " + sig.adx : "") + (sig.gap != null ? " · 이격 " + sig.gap + "%" : "") + " · " + lv + "배 교차" }); say(same ? "진입 (있던 포지션에 더함)" : "진입"); await aSetup(G, lsm); }
// 손절가 (진입가에서 % / 흡수 봉 끝에서 %)
function aSlOf(e, up, o, hi, lo) { const s = o.slm === "bar" ? (up ? Math.max(hi, e) * (1 + o.slv / 100) : Math.min(lo, e) * (1 - o.slv / 100)) : e * (1 + (up ? 1 : -1) * o.slv / 100), mn = e * 0.001; return Math.abs(s - e) < mn ? e + (up ? mn : -mn) : s; }
const aSide = (G, lsm) => Object.assign({ instId:G.inst, side:G.side === "short" ? "buy" : "sell" }, lsm ? { posSide:G.side } : { reduceOnly:true });
async function aPutSL(G, lsm, px) { const ii = await gInfo(G.inst), t = fTick(rTick(px, ii.tick), ii.tick), z = aRem(G), id = "das" + G.id + (G.slN = (G.slN || 0) + 1), d = await priv("POST", "/api/v5/trade/order-algo", Object.assign({ tdMode:AMGN, ordType:"conditional", slTriggerPx:t, slOrdPx:"-1", slTriggerPxType:"last", sz:String(z), algoClOrdId:id }, aSide(G, lsm))); G.slId = d[0] && d[0].algoId; G.sl = +t; G.slSz = z; G.slAt = Date.now(); saveSt(); }
// 손절·익절 걸기 (진입 직후, 또는 다시 켜졌을 때 이어서) · 진입 직후와 3초 확인이 겹쳐도 한 번만
async function aSetup(G, lsm) { if (ABXW.set[G.id]) return; ABXW.set[G.id] = 1; try { await aSetup1(G, lsm); } finally { delete ABXW.set[G.id]; } }
async function aSetup1(G, lsm) { const up = G.side === "short", q = up ? -1 : 1, ii = await gInfo(G.inst), f = x => fTick(rTick(x, ii.tick), ii.tick);
  if (!G.ph) { let o = null; for (let i = 0; i < 5; i++) { o = await lnFind(G.inst, "dae" + G.id); if (o && (o.state === "filled" || o.state === "canceled")) break; await sleep(400); } if (!o || (o.state !== "filled" && o.state !== "canceled")) return;      // 아직 모르면 aWatch 가 이어서
    if (!(+o.accFillSz > 0)) { aDel(G); saveSt(); await note("🧲 " + gSym(G.inst) + " 진입 주문이 체결되지 않아서 없던 일로 했어요", 1); return; }
    G.E = +o.avgPx || G.E; G.sz = +o.accFillSz; G.fee = +o.fee || -FT * G.E * G.sz * ii.ct; G.sl = +f(aSlOf(G.E, up, G.o, G.hl[0], G.hl[1])); G.ph = 1; saveSt(); }
  if (!G.slId && !G.slGone) try { await aPutSL(G, lsm, G.sl); } catch (e) { await errOnce("absl" + G.id, "🧲 " + gSym(G.inst) + " 손절 걸기 실패 — " + e.message + " (3초마다 다시 시도)"); }
  if (!G.parts.length) { const sz = aRem(G), n = Math.max(1, Math.min(G.o.n, Math.floor(sz / ii.min + 1e-9))), one = Math.max(ii.min, aN(Math.floor(sz / n / ii.lot + 1e-9) * ii.lot)); let left = sz; for (let i = 0; i < n; i++) { const z = i === n - 1 ? aN(left) : one; left -= z; G.parts.push({ cid:"dat" + G.id + (i + 1), px:+f(G.E * (1 + q * G.o.step * (i + 1) / 100)), sz:z, f:0, st:"" }); } saveSt(); }
  for (const t of G.parts) if (!t.st) try { await priv("POST", "/api/v5/trade/order", Object.assign({ tdMode:AMGN, ordType:"limit", px:f(t.px), sz:String(t.sz), clOrdId:t.cid }, aSide(G, lsm))); t.st = "on"; } catch (e) { const o = await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + t.cid).then(r => r[0]).catch(() => null); if (o) { t.st = "on"; continue; } t.tr = (t.tr || 0) + 1; if (t.tr >= 5) { t.st = "fail"; await note("🧲 " + gSym(G.inst) + " 익절 " + f(t.px) + " 걸기 실패 — " + e.message, 1); } }
  saveSt(); if (!G.said) { G.said = 1; saveSt(); await note(AUTOT.in + " " + (up ? "🔴 숏" : "🟢 롱") + " " + gSym(G.inst) + "\n" + (G.head || "흡수 역추세") + "\n" + G.sz + "계약 시장가 " + f(G.E) + " · " + G.lev + "배 교차 (증거금 약 " + G.mg + " USDT) · 손절 " + f(G.sl) + " · 익절 " + G.parts.map(t => f(t.px) + "(" + t.sz + ")").join(" → ") + (G.parts.length > 1 ? " · 1차 뒤 손절은 본절로" : "") + (G.parts.length < G.o.n ? " · 수량이 적어 " + G.parts.length + "번만 나눔" : "") + (G.with ? "\n이미 있던 " + G.with + "계약과 합쳐졌어요 — 이 손절·익절은 새로 들어간 " + G.sz + "계약만 정리해요" : "") + (C.demo ? " · 모의투자" : "")); } }

// ---------- 관리: 거래마다 익절·손절 확인 → 1차 뒤 본절, 그다음 한 단계씩 · 직접 정리한 수량은 체결 기록으로 가려냄 ----------
const aBeyond = (G, px, s) => G.side === "long" ? px <= s : px >= s;
function aBook(G, z, px, fee, ct) { z = Math.min(z, aRem(G)); if (!(z > 0)) return; G.out = aN((G.out || 0) + z); if (px > 0) G.pnl = (G.pnl || 0) + (G.side === "long" ? 1 : -1) * (px - G.E) * z * ct; G.fee = (G.fee || 0) + (fee || 0); }
async function aRef(G, ii, al) {                                              // 이 거래의 익절·손절 주문이 어떻게 됐는지
  for (const t of G.parts) if (t.st === "on") { const o = (await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&clOrdId=" + t.cid).catch(() => []))[0]; if (!o) continue; const z = o.state === "filled" ? Math.max(+o.accFillSz || 0, t.sz) : +o.accFillSz || 0, fe = o.fee != null && o.fee !== "" ? +o.fee : -FM * t.px * z * ii.ct;
      if (z > (t.f || 0) + 1e-9) { aBook(G, aN(z - (t.f || 0)), +o.avgPx || t.px, fe - (t.fe || 0), ii.ct); t.f = z; t.fe = fe; }
      if (o.state === "filled") t.st = "done"; else if (/cancel/.test(o.state || "")) t.st = "gone"; else if (+o.px > 0) t.px = +o.px; }
  if (!G.slId || aRem(G) <= 0) return; const x = al.find(z => z.algoId === G.slId);
  if (x) { G.slMiss = 0; if (+x.slTriggerPx > 0 && Date.now() - (G.slAt || 0) > 6000 && Math.abs(+x.slTriggerPx - G.sl) > ii.tick / 2) { G.sl = +x.slTriggerPx; await note("🧲 " + gSym(G.inst) + " 손절가를 " + x.slTriggerPx + "(으)로 바꾸신 걸 확인했어요"); } return; }
  const d = (await priv("GET", "/api/v5/trade/order-algo?algoId=" + G.slId).catch(() => []))[0]; if (!d) return;
  if (/effective/.test(d.state || "")) { const oid = d.ordId || (d.ordIdList || [])[0], o = oid ? (await priv("GET", "/api/v5/trade/order?instId=" + G.inst + "&ordId=" + oid).catch(() => []))[0] : null; if (o && o.state === "live") return; if (oid) aSeen(oid); const z = aRem(G); aBook(G, z, (o && +o.avgPx) || +d.actualPx || G.sl, o && o.fee ? +o.fee : -FT * G.sl * z * ii.ct, ii.ct); G.slId = null; G.end = G.k ? "본절·따라간 손절" : "손절"; }
  else if (d.state === "canceled") { if ((G.slMiss = (G.slMiss || 0) + 1) >= 3) { G.slId = null; G.slGone = 1; await note("🧲 " + gSym(G.inst) + " 손절 주문을 직접 지우신 걸 확인했어요 — 봇이 다시 걸지 않아요 (남은 " + aRem(G) + "계약 손절 없음)", 1); } }
  else if (/fail/.test(d.state || "")) { G.slId = null; await note("🧲 " + gSym(G.inst) + " 손절 주문이 실패해서 다시 걸어요", 1); } }
const aSeen = id => { const L = S.aseen = S.aseen || []; if (!L.includes(id)) { L.unshift(id); if (L.length > 200) L.length = 200; } };
// 봇의 흡수 주문이 아닌 정리 체결(직접 정리·다른 전략·강제청산)을 어느 수량에서 뺄지: 이 거래 수량과 똑같으면 이 거래, 아니면 원래 있던 포지션부터
async function aExt(inst, side, lsm, base, since, ii) { const cs = side === "long" ? "sell" : "buy", own = (S.gpos && S.gpos[inst] && S.gpos[inst].side === side) || (inst === INST && [S.pos, S.lw].some(x => x && x.lg === (side === "long")));
  let F = (await priv("GET", "/api/v5/trade/fills?instType=SWAP&instId=" + inst + "&limit=100")).filter(x => x.instId === inst && x.side === cs && (!lsm || x.posSide === side) && +x.ts >= since - 5e3 && !/^da[tx]/.test(x.clOrdId || "") && !(S.aseen || []).includes(x.ordId)); const O = {};
  if (F.some(x => !x.clOrdId)) { const al = await priv("GET", "/api/v5/trade/orders-algo-pending?ordType=conditional&instId=" + inst); for (const G of aL(inst, side)) await aRef(G, ii, al); F = F.filter(x => !(S.aseen || []).includes(x.ordId)); }      // 방금 닿은 이 거래의 손절일 수 있어서 한 번 더 확인
  F.forEach(x => { const o = O[x.ordId] || (O[x.ordId] = { id:x.ordId, cid:x.clOrdId || "", sz:0, v:0, fee:0, pnl:0, ts:+x.ts }); o.sz += +x.fillSz; o.v += +x.fillSz * +x.fillPx; o.fee += +x.fee || 0; o.pnl += +x.fillPnl || 0; });
  for (const o of Object.values(O).sort((x, y) => x.ts - y.ts)) { aSeen(o.id); let z = aN(o.sz); const px = o.v / o.sz, tl = ii.lot * 0.6, eq = (x, y) => Math.abs(x - y) < tl, bot = /^(dg|ds|dl|ln)/.test(o.cid), L = aL(inst, side).filter(G => aRem(G) > 0).sort((x, y) => y.at - x.at), take = (G, q, w) => { aBook(G, q, px, o.fee * q / o.sz, ii.ct); if (aRem(G) <= 0) G.end = w; else G.cut = 1; };
    const hit = L.find(G => o.cid.startsWith("dam" + G.id)) || (bot ? null : L.find(G => eq(aRem(G), z) && (base < z - tl || G.slGone || G.slMiss))); if (hit) { take(hit, Math.min(z, aRem(hit)), "직접 정리"); continue; }
    const b = Math.min(Math.max(0, base), z); base = aN(base - b); z = aN(z - b);
    if (b > tl && !bot && !own) { const pn = (o.pnl + o.fee) * b / o.sz; await tg((pn >= 0 ? "💵" : "💸") + " [정리 손익] " + gSym(inst) + " " + (side === "long" ? "롱" : "숏") + " " + pNum(b) + "계약 정리 (" + pNum(px) + ")\n순수익 " + sg2(pn) + " USDT · 진입 수수료 빼기 전"); }
    for (const G of L) { if (z <= tl) break; const q = Math.min(z, aRem(G)); take(G, q, bot ? "다른 전략 주문으로 정리" : "직접 정리"); z = aN(z - q); } }
  return base; }
async function aClose(G, lsm, why) { const ii = await gInfo(G.inst), z = aRem(G), cid = "dax" + G.id + (G.xn = (G.xn || 0) + 1);      // 이 거래 수량만 시장가로
  for (const t of G.parts) if (t.st === "on") await aKill(G.inst, { clOrdId:t.cid });
  await priv("POST", "/api/v5/trade/order", Object.assign({ tdMode:AMGN, ordType:"market", sz:String(z), clOrdId:cid }, aSide(G, lsm))); await sleep(500); const o = await lnFind(G.inst, cid); aBook(G, z, (o && +o.avgPx) || G.sl, o && o.fee ? +o.fee : -FT * G.sl * z * ii.ct, ii.ct); G.end = why; saveSt(); }
async function aEnd(G, lsm) { const ii = await gInfo(G.inst); for (const t of G.parts) if (t.st === "on") await aKill(G.inst, { clOrdId:t.cid }); if (G.slId) await aKill(G.inst, { algoId:G.slId });
  const pnl = (G.pnl || 0) + (G.fee || 0), k = G.parts.filter(t => t.st === "done").length; aDel(G); (S.aend = S.aend || {})[aKey(G.inst, G.side)] = Date.now(); saveSt(); try { (await priv("GET", "/api/v5/account/positions-history?instId=" + G.inst + "&limit=2")).filter(h => h.direction === G.side && +h.uTime >= G.at).forEach(phRec); } catch (e) {}
  await note(autoEnd(G.est ? null : pnl) + " " + (G.side === "long" ? "롱" : "숏") + " " + gSym(G.inst) + " · 흡수 역추세 끝남 (익절 " + k + "/" + G.parts.length + "번" + (G.end && k < G.parts.length ? " · " + G.end : "") + ")" + (G.est ? "" : "\n순수익 " + (pnl >= 0 ? "+" : "") + pnl.toFixed(2) + " USDT" + (G.mg ? " (증거금 대비 " + (pnl >= 0 ? "+" : "") + (pnl / G.mg * 100).toFixed(1) + "%)" : "") + " · 수수료 뺀 값"), !G.est && pnl < 0); if (!G.est) await guardRes("abs", pnl); }
// 주문 취소 — 실패하면 적어 두고 없어진 게 확인될 때까지 다시 시도 (남은 주문이 나중에 다른 수량을 닫지 않게)
const aCan = (inst, x) => x.algoId ? priv("POST", "/api/v5/trade/cancel-algos", [{ algoId:x.algoId, instId:inst }]) : priv("POST", "/api/v5/trade/cancel-order", { instId:inst, clOrdId:x.clOrdId });
async function aKill(inst, x) { try { await aCan(inst, x); } catch (e) { (S.aorph = S.aorph || []).push(Object.assign({ inst, n:0 }, x)); saveSt(); } }
async function aOrph() { for (const x of (S.aorph || []).slice()) { try { const o = (await priv("GET", x.algoId ? "/api/v5/trade/order-algo?algoId=" + x.algoId : "/api/v5/trade/order?instId=" + x.inst + "&clOrdId=" + x.clOrdId))[0]; if (o && /^(live|partially_filled|pause)$/.test(o.state || "")) { await aCan(x.inst, x); continue; } } catch (e) { if (++x.n < 40) continue; } S.aorph = S.aorph.filter(y => y !== x); saveSt(); } }
async function aFix(G, lsm, ii) {                                             // 남은 수량·단계에 맞게 손절과 익절을 고침
  const q = G.side === "long" ? 1 : -1, rem = aRem(G), k = G.k = Math.min(G.o.n, G.parts.filter(t => t.st === "done").length), f = x => fTick(rTick(x, ii.tick), ii.tick);
  if (G.cut) { let on = G.parts.filter(t => t.st === "on"), sum = on.reduce((a, t) => a + t.sz - (t.f || 0), 0); while (on.length && sum > rem + ii.lot / 2) { const t = on.pop(); try { await priv("POST", "/api/v5/trade/cancel-order", { instId:G.inst, clOrdId:t.cid }); } catch (e) { return; } t.st = "gone"; sum = aN(sum - (t.sz - (t.f || 0))); const left = aN(rem - sum); if (left >= ii.min && sum <= rem) { G.parts.push({ cid:"dat" + G.id + (G.parts.length + 1), px:t.px, sz:left, f:0, st:"" }); break; } } G.cut = 0; saveSt(); }
  if (!G.slId || G.slGone) return; let s = k === 1 || (k > 1 && !G.o.trail) ? G.E * (1 + q * ABEP) : k > 1 ? G.E * (1 + q * G.o.step * (k - 1) / 100) : 0, why = k === 1 || !G.o.trail ? "본절(수수료 포함)" : (k - 1) + "차 익절가"; const mv = k > (G.mv || 0) && s && q * (+f(s) - G.sl) > ii.tick / 2;      // 직접 더 좋은 자리로 옮겨 둔 손절은 그대로
  if (mv) { const px = gWsFresh(G.inst) ? GWS.px[G.inst] : +((await pub("/api/v5/market/ticker?instId=" + G.inst))[0] || {}).last; if (px > 0 && aBeyond(G, px, +f(s))) return aClose(G, lsm, why + " 자리를 이미 지나 시장가로 정리"); }
  const szc = G.own && Math.abs((G.slSz || 0) - rem) > ii.lot / 2; if (!mv && !szc) { G.mv = Math.max(G.mv || 0, k); return; }
  const b = { instId:G.inst, algoId:G.slId }; if (mv) Object.assign(b, { newSlTriggerPx:f(s), newSlOrdPx:"-1", newSlTriggerPxType:"last" }); if (szc) b.newSz = String(rem);
  try { await priv("POST", "/api/v5/trade/amend-algos", b); if (mv) G.sl = +f(s); G.slSz = rem; G.slAt = Date.now(); } catch (e) { const old = G.slId; await aPutSL(G, lsm, mv ? s : G.sl); await aKill(G.inst, { algoId:old }); }      // 못 바꾸면 새로 걸고 옛것을 지움
  G.mv = Math.max(G.mv || 0, k); saveSt(); if (mv) await note("📌 [자동매매] 🧲 " + gSym(G.inst) + " " + k + "차 익절 → 손절을 " + why + " " + f(s) + "(으)로 옮겼어요"); }
async function aWatch() { if (!aL().length || !C.key || ABXW.busy) return false; ABXW.busy = true;
  try { const lsm = (await acct()).posMode === "long_short_mode", all = await priv("GET", "/api/v5/account/positions?instType=SWAP");      // 포지션을 먼저, 주문을 나중에 읽음 (그 사이 익절돼도 '남의 수량'이 줄어 보이지 않게)
    for (const key of new Set(aL().map(G => aKey(G.inst, G.side)))) { const [inst, side] = key.split("|"); try { const ii = await gInfo(inst), p = all.find(x => x.instId === inst && x.mgnMode === AMGN && aMine(x, side, lsm)), P = p ? Math.abs(+p.pos) : 0, tl = ii.lot * 0.6, now = Date.now(); if (p) gSee(inst, side);
        for (const G of aL(inst, side)) if (!G.ph && now - G.at > 4000) await aSetup(G, lsm);
        const L = aL(inst, side); L.forEach(G => { if (!G.own && G.fee == null) G.fee = -FT * G.E * G.sz * ii.ct; }); if (L.some(G => !G.ph || now - G.at < 5000 || ABXW.set[G.id])) continue;
        const al = await priv("GET", "/api/v5/trade/orders-algo-pending?ordType=conditional&instId=" + inst); for (const G of L) await aRef(G, ii, al);
        const T = () => aN(L.reduce((t, G) => t + aRem(G), 0)), B = aB(), pv = B[key] || (B[key] = { q:Math.max(0, aN(P - T())), at:now }); let b = aN(P - T());
        if (b < pv.q - tl) { pv.q = await aExt(inst, side, lsm, pv.q, pv.at, ii); b = aN(P - T()); if (b < -tl) { if ((pv.neg = (pv.neg || 0) + 1) >= 4) { for (const G of L.slice().sort((x, y) => y.at - x.at)) { const z = Math.min(aRem(G), -b); if (z > tl) { aBook(G, z, 0, 0, ii.ct); G.est = 1; if (aRem(G) <= 0) G.end = "포지션이 줄어 있었어요"; else G.cut = 1; b = aN(b + z); } } pv.neg = 0; pv.q = Math.max(0, b); } } else { pv.neg = 0; pv.q = Math.max(0, b); } pv.at = now; pv.up = null; }
        else if (b > pv.q + tl) { if (pv.up != null && Math.abs(pv.up - b) < tl) { pv.q = b; pv.up = null; } else pv.up = b; pv.at = now; }      // 늘어난 건 두 번 연속 같을 때만
        else { pv.at = now; pv.up = null; pv.neg = 0; }
        for (const G of L) { if (aRem(G) < tl) { await aEnd(G, lsm); continue; } if (!p) continue; await aFix(G, lsm, ii); if (aRem(G) < tl) { await aEnd(G, lsm); continue; } if ((!G.slId && !G.slGone) || G.parts.some(t => !t.st)) await aSetup(G, lsm);
          const px = gWsFresh(inst) ? GWS.px[inst] : G.slId ? 0 : +((await pub("/api/v5/market/ticker?instId=" + inst))[0] || {}).last, q = side === "long" ? 1 : -1;
          if (!G.slGone && px > 0 && G.sl > 0 && aBeyond(G, px, G.sl * (1 - q * 5e-4))) { if ((G.bad = (G.bad || 0) + 1) >= 2) { G.bad = 0; await aClose(G, lsm, "손절가를 지났는데 안 닫혀서 시장가로 정리"); await aEnd(G, lsm); } } else G.bad = 0; }      // 거래소 손절이 안 먹었을 때 대신 닫음
        saveSt();
      } catch (e) { await errOnce("abw" + key, "🧲 " + gSym(inst) + " 관리 중 오류 — " + e.message + " (3초마다 다시 시도)"); } }
    return true; } finally { ABXW.busy = false; } }
// 같은 코인·방향에 흡수 거래가 섞여 있을 때, 다른 전략이 볼 '자기 수량' (없으면 null = 그대로 씀, -1 = 지금은 모름 → 다음에)
async function aOthers(inst, side) { const L = aL(inst, side); if (!L.length) return null; if (L.some(G => Date.now() - G.at < 10e3) || !(await aWatch().catch(() => false))) return -1; const b = aB()[aKey(inst, side)]; return b && !b.neg && b.up == null ? b.q : -1; }
function aFast(inst, p) { if (!S.apos) return; const hit = aL(inst).some(G => { if (!G.ph) return false; const t = G.parts.find(x => x.st === "on"); return (t && (G.side === "long" ? p >= t.px : p <= t.px)) || (G.sl > 0 && !G.slGone && aBeyond(G, p, G.sl)); }); if (!hit) return; const now = Date.now(); if (now - (ABXW.kick[inst] || 0) < 800) return; ABXW.kick[inst] = now; setTimeout(() => aWatch().catch(() => {}), 150); }      // 익절가·손절가에 닿으면 바로 확인
async function aLoop() { try { if ((S.aorph || []).length) await aOrph(); if (aL().length) await aWatch(); if (C.on.abs && C.mode !== "off" && C.abx.adx) for (const i of aCoins()) { const g = AX[i]; if (!g || Date.now() >= g.t + 2 * 36e5 + 3000) { await aAdx(i).catch(() => {}); break; } } } catch (e) { await errOnce("abloop", "🧲 흡수 포지션 확인 중 오류 — " + e.message); } }
const abxStat = () => ({ cfg:C.abx, def:ABXDEF, rng:ABXR, pos:Object.values(S.apos || {}), sig:(S.asig || []).slice(0, 10), day:aDay().n, rec:!!ABSR.p, adx:Object.fromEntries(aCoins().filter(i => AX[i]).map(i => [gSym(i), +AX[i].v.toFixed(1)])) });
const abxLine = () => "🧲 흡수 자동 진입: " + (C.on.abs ? "켜짐 · 오늘 " + aDay().n + "번 · " + abxTxt(C.abx) + "\n끄려면 /흡수진입끔" : "꺼짐 (차트 🤖 칸에서 켜요)") + Object.values(S.apos || {}).map(G => "\n  " + gSym(G.inst) + " " + (G.side === "long" ? "롱" : "숏") + " " + lnP(G.E) + " · 손절 " + lnP(G.sl) + " · 익절 " + G.k + "/" + G.parts.length + " · 남은 " + aRem(G) + "계약").join("");

function markOld() { [].concat(W.sig, W.psig, W.xsig.patx, W.xsig.fab).forEach(s => { if (s.ready && !S.done[s.id]) S.done[s.id] = "old"; }); saveSt(); }

// ---------- 설정 마법사 ----------
// 한 줄씩 받기: 미리 들어온 줄은 쌓아 뒀다가 순서대로 (붙여넣기·빠른 입력도 안 잃어버림). hide = 입력을 * 로 보여줌
function asker(rl) { const q = [], wait = []; let mute = false, pr = "";
  const w = rl._writeToOutput;
  rl._writeToOutput = function (s) { if (!mute || s === "\r\n" || s === "\n") return w.call(rl, s);
    if (pr && s.startsWith(pr)) return w.call(rl, pr + "*".repeat(s.length - pr.length));      // 화면을 다시 그릴 때도 질문 글자는 보이게
    w.call(rl, s.replace(/[^\r\n]/g, "*")); };
  rl.on("line", l => { const a = l.trim(); mute = false; if (wait.length) wait.shift()(a); else q.push(a); });
  return (prompt, hide) => new Promise(res => { pr = prompt; rl.setPrompt(prompt); rl.prompt(); mute = !!hide;
    const done = a => { mute = false; res(a); }; if (q.length) done(q.shift()); else wait.push(done); }); }
async function myIp() { for (const u of ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"]) { try { const t = (await (await fetch(u)).text()).trim(); if (/^[\d.:a-f]+$/i.test(t)) return t; } catch (e) {} } return "(확인 못 함)"; }
async function setup(only) {
  const rl = readline.createInterface({ input:process.stdin, output:process.stdout, terminal:!!process.stdin.isTTY }), ask0 = asker(rl), ask = (_, q, h) => ask0(q, h);
  const yes = async (q, d) => { const a = (await ask(rl, q + (d ? " [Y/n] " : " [y/N] "))).toLowerCase(); return a ? /^(y|ㅛ|예|네|응)/.test(a) : d; };
  const NMx = { bnf:T("4시간 BNF", "4H BNF"), pat:T("15분 패트릭 · BNF 반대", "15m Patrick (opposite to BNF)") };
  console.log(T("\n===== 단타차트 자동 주문 서버 설정 =====", "\n===== Danta chart auto-trader setup ====="));
  if (only !== "tg") {
    const ip = await myIp();
    console.log(T("\n이 서버의 IP: ", "\nThis server's IP: ") + ip);
    console.log(T("OKX에서 API 키를 새로 만들 때: 권한은 '읽기 + 거래'만 (출금 끔), IP 허용 목록에 위 IP를 넣어 주세요.\n(IP를 넣으면 14일 미사용 자동 삭제도 안 되고, 키가 새도 다른 곳에서는 못 써요)\n",
      "Create a NEW OKX API key: permissions = Read + Trade only (NO Withdraw),\nand put the IP above in the key's IP allowlist. Then answer below.\n"));
    for (let t = 0; t < 3; t++) {
      C.demo = await yes(T("모의투자(데모) 키인가요?", "Is it a DEMO-trading key? (n = real account)"), false);
      C.key = await ask(rl, "API Key: "); C.secret = await ask(rl, T("Secret Key (입력해도 * 로 보여요): ", "Secret Key (shown as *): "), 1); C.pass = await ask(rl, T("Passphrase (입력해도 * 로 보여요): ", "Passphrase (shown as *): "), 1);
      try { await syncTime(); ACC = null; const a = await acct(true), av = await avail();
        console.log(T("\n✅ 연결됐어요 · " + (C.demo ? "모의투자" : "실거래") + " · " + (a.posMode === "long_short_mode" ? "롱/숏 양방향" : "단방향") + " 모드 · Trading 가용 " + av.toFixed(2) + " USDT",
          "\nOK - connected · " + (C.demo ? "DEMO" : "REAL") + " account · " + (a.posMode === "long_short_mode" ? "long/short" : "one-way") + " mode · Trading available " + av.toFixed(2) + " USDT"));
        if (a.acctLv === "1") console.log(T("⚠ 현물 전용 계정 모드예요. OKX 앱 → 거래 설정에서 계정 모드를 바꿔야 선물 주문이 돼요.", "WARNING: account is in spot-only mode. Change account mode in OKX settings to trade futures."));
        break; }
      catch (e) { console.log(T("\n❌ 연결 실패 — " + e.message + "\n다시 입력해 주세요 (" + (t + 1) + "/3)\n", "\nFAILED - " + errEn(e.message) + "\nPlease enter again (" + (t + 1) + "/3)\n")); if (t === 2) { rl.close(); process.exit(1); } } }
    console.log(T("\n[전략과 배율] 백테스트(잔고 전부 증거금): 3배·5배 추천", "\n[Strategies & leverage] backtest, whole balance as margin: 3x or 5x recommended"));
    for (const st of ["bnf", "pat"]) {
      C.on[st] = await yes(T(NMx[st] + " 쓸까요?", "Use " + NMx[st] + "?"), true);
      if (C.on[st]) { Object.keys(LEVT[st]).forEach(v => { const b = LEVT[st][v], g = { ok:"", "추천":T(" (추천)", " (recommended)"), "주의":T(" (주의)", " (caution)"), "위험":T(" (위험)", " (risky)") }[b[3]];
          console.log("   " + v + T("배: ", "x: ") + b[0] + "% / " + b[1] + "% · " + T("가장 나쁜 달 ", "worst month ") + b[2] + "%" + g); });
        const a = +(await ask(rl, T("   배율 (Enter = " + lev(st) + "배): ", "   Leverage (Enter = " + lev(st) + "x): "))); if (a >= 1 && a <= 50) C.lev[st] = Math.round(a); console.log("   -> " + lev(st) + T("배", "x")); } }
    const m = await ask(rl, T("\n시작 모드: 1) 자동 주문  2) 알림만 (주문 안 함)  [Enter = 1]: ", "\nStart mode: 1) auto-trade  2) alerts only (no orders)  [Enter = 1]: "));
    C.mode = m === "2" ? "alert" : "live"; }
  if (only === "tg" || await yes(T("\n텔레그램으로 알림 받고 명령(/상태 /끔 /자동)도 쓸까요?", "\nUse Telegram for alerts and commands?"), true)) {
    console.log(T("텔레그램에서 @BotFather → /newbot → 이름 정하기 → 받은 토큰(숫자:영문)을 넣어 주세요.", "In Telegram: @BotFather -> /newbot -> choose names -> enter the token (numbers:letters)."));
    const tok = await ask(rl, T("봇 토큰 (건너뛰려면 Enter): ", "Bot token (Enter = skip): "));
    if (tok) { C.tg.token = tok; console.log(T("이제 텔레그램에서 방금 만든 봇을 열고 /start 를 보내 주세요. (2분 기다려요)", "Now open your new bot in Telegram and send /start  (waiting 2 minutes)"));
      let got = null; for (let i = 0; i < 40 && !got; i++) { try { const r = await (await fetch(TG_BASE + "/bot" + tok + "/getUpdates?timeout=0")).json();
          if (!r.ok) { console.log(T("토큰이 틀렸어요 — ", "Wrong token - ") + (r.description || "")); break; }
          const u = (r.result || []).filter(x => x.message).pop(); if (u) { got = u.message.chat.id; S.tgOff = u.update_id + 1; } } catch (e) {} if (!got) await sleep(3000); }
      if (got) { C.tg.chat = String(got); await tg("✅ 단타 자동 주문 봇 연결됐어요. 명령: /상태 /끔 /알림 /자동", got); console.log(T("✅ 텔레그램 연결됐어요 (방에 테스트 메시지를 보냈어요)", "OK - Telegram connected (a test message was sent)")); }
      else console.log(T("메시지를 못 받았어요 — 나중에 'dantabot tg' 로 다시 할 수 있어요", "No message received - run 'dantabot tg' later to retry")); } }
  rl.close(); S.since = Date.now(); saveCfg(); saveSt();
  console.log(T("\n저장했어요. 모드: " + ({ live:"자동 주문", alert:"알림만", off:"꺼짐" }[C.mode]) + " · " + ["bnf", "pat"].filter(s => C.on[s]).map(s => NM[s] + " " + lev(s) + "배").join(" + ") + "\n",
    "\nSaved. Mode: " + ({ live:"auto-trade", alert:"alerts only", off:"off" }[C.mode]) + " · " + ["bnf", "pat"].filter(s => C.on[s]).map(s => NMx[s] + " " + lev(s) + "x").join(" + ") + "\n")); }
// 영어 콘솔용 오류 설명 (OKX 코드 그대로 보여주기)
function errEn(m) { const c = (m.match(/\[(\d+)/) || [])[1], E = { "50111":"wrong API key", "50113":"wrong Secret key", "50105":"wrong Passphrase", "50110":"this server IP is not in the key's IP allowlist", "50101":"demo/real key setting mismatch", "50102":"server clock out of sync", "50120":"key lacks permission" };
  return (E[c] || "OKX error") + (c ? " [" + c + "]" : "") + (/연결 못 함/.test(m) ? " (cannot reach OKX)" : ""); }

// ---------- 브라우저로 설정 (콘솔 타이핑 대신 붙여넣기) ----------
//  https://서버IP:8443/한번쓰는코드 → 키·배율·텔레그램 입력 → OKX 확인 → 저장. 자체 서명 인증서(TLS)로 암호화, 30분 뒤 자동 종료
const clampLev = v => { const n = Math.round(+v); return n >= 1 && n <= 50 ? n : 3; };
function wsPage(tok) { const lv = st => [1, 2, 3, 5, 7, 10, 15, 20].map(v => '<option value="' + v + '"' + (v === 3 ? " selected" : "") + ">" + v + "배" + (v === 3 || v === 5 ? " (추천)" : v >= 10 ? " (위험)" : v === 7 ? " (주의)" : "") + "</option>").join("");
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>단타 자동 주문 봇 설정</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:20px auto;padding:0 14px;color:#131722}h1{font-size:20px}fieldset{border:1px solid #e0e3eb;border-radius:10px;margin:12px 0;padding:10px 12px}
legend{font-weight:700}label{display:block;margin:8px 0 3px;font-size:14px}input[type=text],input[type=password],select{width:100%;box-sizing:border-box;padding:9px;font-size:15px;border:1px solid #c8ccd6;border-radius:7px}
.row{display:flex;gap:14px;align-items:center}.note{font-size:12.5px;color:#6a6d78}button{padding:11px 16px;font-size:15px;border:0;border-radius:8px;background:#2962FF;color:#fff;margin-top:8px}
button.g{background:#089981}#msg,#tgmsg{margin-top:8px;font-size:14px;white-space:pre-wrap}.ok{color:#089981}.bad{color:#F23645}</style></head><body>
<h1>🤖 단타 자동 주문 봇 설정</h1><p class="note">이 페이지는 서버(${"${IP}"})에 바로 연결돼 있어요. 키는 이 서버에만 저장되고 다른 곳으로 가지 않아요.</p>
<fieldset><legend>1. OKX API 키</legend>
<div class="row"><label><input type="radio" name="demo" value="0" checked> 실거래 키</label><label><input type="radio" name="demo" value="1"> 모의투자 키</label></div>
<label>API Key</label><input type="text" id="key" autocomplete="off" spellcheck="false">
<label>Secret Key</label><input type="password" id="secret" autocomplete="off">
<label>Passphrase</label><input type="password" id="pass" autocomplete="off">
<label class="row" style="font-size:13px"><input type="checkbox" onclick="for(const i of ['secret','pass'])document.getElementById(i).type=this.checked?'text':'password'"> 입력한 값 보이기</label></fieldset>
<fieldset><legend>2. 전략과 배율</legend>
<label class="row"><input type="checkbox" id="bnf" checked> 4시간 BNF</label><select id="lbnf">${lv("bnf")}</select>
<label class="row"><input type="checkbox" id="pat" checked> 15분 패트릭 · BNF 반대</label><select id="lpat">${lv("pat")}</select>
<label>시작 모드</label><select id="mode"><option value="live">자동 주문</option><option value="alert">알림만 (주문 안 함)</option></select>
<p class="note">백테스트(잔고 전부 증거금): 3배 연 +26~36% · 5배 연 +44~60% (4시간 BNF 기준)</p>
<button onclick="save()">저장하고 OKX 연결 확인</button><div id="msg"></div></fieldset>
<fieldset><legend>3. 텔레그램 (선택)</legend><p class="note">텔레그램 @BotFather → /newbot → 이름 정하기 → 받은 토큰을 붙여넣고, 만든 봇에게 /start 를 보낸 뒤 버튼을 누르세요.</p>
<label>봇 토큰</label><input type="text" id="tg" autocomplete="off" spellcheck="false"><button class="g" onclick="tgc()">텔레그램 연결</button><div id="tgmsg"></div></fieldset>
<button onclick="fin()" style="background:#131722">설정 끝내기</button> <span class="note">끝내면 봇이 바로 시작돼요.</span>
<script>const T="/${tok}",$=i=>document.getElementById(i);async function post(p,o){const r=await fetch(T+p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(o)});return r.json()}
async function save(){$("msg").textContent="확인 중…";$("msg").className="";const o={demo:document.querySelector("input[name=demo]:checked").value==="1",key:$("key").value,secret:$("secret").value,pass:$("pass").value,bnf:$("bnf").checked,pat:$("pat").checked,lbnf:$("lbnf").value,lpat:$("lpat").value,mode:$("mode").value};
const r=await post("/save",o).catch(e=>({ok:false,msg:"서버에 연결 못 함"}));$("msg").textContent=(r.ok?"✅ ":"❌ ")+r.msg;$("msg").className=r.ok?"ok":"bad"}
async function tgc(){$("tgmsg").textContent="텔레그램 확인 중… (최대 1분)";$("tgmsg").className="";const r=await post("/tg",{token:$("tg").value}).catch(e=>({ok:false,msg:"서버에 연결 못 함"}));$("tgmsg").textContent=(r.ok?"✅ ":"❌ ")+r.msg;$("tgmsg").className=r.ok?"ok":"bad"}
async function fin(){const r=await post("/done",{}).catch(e=>({ok:true,msg:"끝났어요"}));document.body.innerHTML="<h1>"+(r.ok?"✅ ":"❌ ")+r.msg+"</h1><p>이 창은 닫아도 돼요.</p>"}</script></body></html>`; }
async function websetup() {
  const https = require("https"), { execFileSync } = require("child_process");
  const kf = path.join(DIR, ".ws.key"), cf = path.join(DIR, ".ws.crt"), PORT = +process.env.WS_PORT || 8443;
  try { execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", kf, "-out", cf, "-days", "2", "-subj", "/CN=dantabot"], { stdio:"ignore" }); }
  catch (e) { console.log("openssl not found - use 'dantabot setup' instead"); process.exit(1); }
  const tok = crypto.randomBytes(3).toString("hex"), ip = process.env.WS_IP || await myIp(); let tries = 0, saved = false;
  const page = wsPage(tok).replace("${IP}", ip);
  return new Promise(resolve => {
    const finish = why => { try { srv.close(); } catch (e) {} try { fs.unlinkSync(kf); fs.unlinkSync(cf); } catch (e) {} console.log("\n" + why + "\n"); resolve(); };
    const srv = https.createServer({ key:fs.readFileSync(kf), cert:fs.readFileSync(cf) }, async (req, res) => {
      const u = new URL(req.url, "https://x"), base = "/" + tok, send = o => { res.writeHead(200, { "Content-Type":"application/json" }); res.end(JSON.stringify(o)); };
      if (!u.pathname.startsWith(base)) { res.writeHead(404); return res.end("not found"); }
      if (req.method === "GET") { res.writeHead(200, { "Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store" }); return res.end(page); }
      let body = ""; for await (const ch of req) { body += ch; if (body.length > 20000) break; } let d = {}; try { d = JSON.parse(body); } catch (e) {}
      const p = u.pathname.slice(base.length);
      if (p === "/save") { if (++tries > 15) return send({ ok:false, msg:"너무 많이 시도했어요 — 서버에서 다시 시작해 주세요" });
        C.demo = !!d.demo; C.key = String(d.key || "").trim(); C.secret = String(d.secret || "").trim(); C.pass = String(d.pass || "");
        try { await syncTime(); ACC = null; const a = await acct(true), av = await avail();
          C.on = { bnf:!!d.bnf, pat:!!d.pat }; C.lev = { bnf:clampLev(d.lbnf), pat:clampLev(d.lpat) }; C.mode = d.mode === "alert" ? "alert" : "live";
          S.since = Date.now(); saveCfg(); saveSt(); saved = true; console.log("OK - API key saved (" + (C.demo ? "DEMO" : "REAL") + ")");
          return send({ ok:true, msg:"연결됐어요 · " + (C.demo ? "모의투자" : "실거래") + " · " + (a.posMode === "long_short_mode" ? "롱/숏 양방향" : "단방향") + " 모드 · Trading 가용 " + av.toFixed(2) + " USDT\n저장했어요: " +
            ["bnf", "pat"].filter(s => C.on[s]).map(s => NM[s] + " " + lev(s) + "배").join(" + ") + " · " + (C.mode === "live" ? "자동 주문" : "알림만") + (a.acctLv === "1" ? "\n⚠ 현물 전용 계정 모드라 선물 주문이 안 돼요 (OKX 거래 설정에서 계정 모드 변경)" : "") }); }
        catch (e) { console.log("FAILED - " + errEn(e.message)); return send({ ok:false, msg:e.message }); } }
      if (p === "/tg") { const t2 = String(d.token || "").trim(); if (!t2) return send({ ok:false, msg:"토큰을 넣어 주세요" });
        const api = (m, q) => fetch(TG_BASE + "/bot" + t2 + "/" + m + (q || ""), { signal:AbortSignal.timeout(15000) }).then(r => r.json());
        let me; try { me = await api("getMe"); } catch (e) { console.log("Telegram unreachable: " + e.message); return send({ ok:false, msg:"서버에서 텔레그램(api.telegram.org)에 연결 못 함 — " + (e.cause && e.cause.code || e.message) }); }
        if (!me.ok) return send({ ok:false, msg:"토큰이 틀렸어요 — " + (me.description || "") });
        const un = "@" + me.result.username;
        try { const wh = await api("getWebhookInfo"); if (wh.ok && wh.result && wh.result.url) return send({ ok:false, msg:un + " 봇은 다른 곳(웹훅)에 연결돼 있어서 쓸 수 없어요 — BotFather에서 새 봇을 만들어 주세요" }); } catch (e) {}
        let seen = 0;
        for (let i = 0; i < 20; i++) { let r; try { r = await api("getUpdates", "?timeout=0"); } catch (e) { await sleep(3000); continue; }
          if (!r.ok) return send({ ok:false, msg:(r.error_code === 409 ? un + " 봇을 다른 프로그램이 같이 쓰고 있어요 — BotFather에서 새 봇을 만들어 주세요" : "텔레그램 오류 — " + (r.description || "")) });
          seen = (r.result || []).length; const m = (r.result || []).filter(x => x.message).pop();
          if (m) { C.tg = { token:t2, chat:String(m.message.chat.id) }; S.tgOff = m.update_id + 1; saveCfg(); saveSt(); await tg("✅ 단타 자동 주문 봇 연결됐어요. 명령: /상태 /끔 /알림 /자동"); console.log("OK - Telegram connected " + un);
            return send({ ok:true, msg:un + " 연결됐어요 — 봇 방에 확인 메시지를 보냈어요" }); }
          await sleep(3000); }
        console.log("Telegram: no /start for " + un);
        return send({ ok:false, msg:"이 토큰은 " + un + " 봇이에요. 이 봇에 /start 가 1분 동안 안 왔어요.\n→ 텔레그램에서 " + un + " 을 열고 '시작' 또는 /start 를 보낸 뒤, 이 버튼을 다시 누르세요.\n(이미 보냈는데도 안 되면 다른 프로그램이 이 봇 메시지를 가져가고 있는 거예요 — 새 봇을 만들어 주세요)" }); }
      if (p === "/done") { send({ ok:saved, msg:saved ? "설정 끝 — 봇이 곧 시작돼요" : "아직 API 키를 저장하지 않았어요 (서버에서 다시 시작해 주세요)" }); return setTimeout(() => finish(saved ? "Setup finished in browser." : "Closed without saving."), 500); }
      res.writeHead(404); res.end("not found"); });
    srv.listen(PORT, () => { console.log("\n=== Open this address in your browser (PC or phone) ===\n\n   https://" + ip + ":" + PORT + "/" + tok + "\n");
      console.log("The browser will warn 'not secure' (self-made certificate): click Advanced -> Proceed.\nPaste the keys there, then press the last button. Waiting up to 30 minutes ... (Ctrl+C to cancel)"); });
    setTimeout(() => finish("Timed out (30 min)."), 30 * 60e3); }); }

// ---------- 차트 연결 통로 (2단계): 차트 → https://bot.도메인 (Caddy) → 이 봇 (127.0.0.1:8787) → OKX ----------
//  OKX 키는 이 서버에만. 차트는 기기 토큰으로 접속 (텔레그램 /승인 으로 발급, 서버에는 해시만 저장)
//  허용한 OKX 기능만 통과 (출금 없음), 차트에서 낸 주문은 텔레그램으로 알림
const API_PORT = +process.env.API_PORT || 8787;
const ALLOW = { GET:["/api/v5/account/config", "/api/v5/account/balance", "/api/v5/account/positions", "/api/v5/account/positions-history", "/api/v5/account/max-size", "/api/v5/account/max-withdrawal",
    "/api/v5/asset/balances", "/api/v5/trade/fills", "/api/v5/trade/fills-history", "/api/v5/trade/orders-algo-pending", "/api/v5/trade/orders-pending",
    "/api/v5/account/bills", "/api/v5/account/bills-archive"],                // 읽기 전용: 수익률 달력에서 자금↔거래 이동(입출금) 반영용
  POST:["/api/v5/account/set-leverage", "/api/v5/asset/transfer", "/api/v5/trade/amend-algos", "/api/v5/trade/amend-order", "/api/v5/trade/cancel-algos", "/api/v5/trade/cancel-order",
    "/api/v5/trade/close-position", "/api/v5/trade/order", "/api/v5/trade/order-algo"] };
const ORIGINS = ["https://ddabak-nh.github.io", "null"];
const PAIR = new Map();                                   // pid → { code, name, at, token }
const hashT = t => crypto.createHash("sha256").update(String(t)).digest("hex");
const devOf = req => { const m = /^Bearer\s+(\S+)/.exec(req.headers.authorization || ""); if (!m) return null; const h = hashT(m[1]); return C.dev && C.dev[h] ? Object.assign({ h }, C.dev[h]) : null; };
async function privRaw(method, p, body) {            // OKX 응답 그대로 (차트가 원래 쓰던 오류 처리를 그대로 쓰게)
  const ts = new Date(Date.now() + tOff).toISOString(), bs = body ? JSON.stringify(body) : "";
  const h = { "OK-ACCESS-KEY":C.key, "OK-ACCESS-SIGN":crypto.createHmac("sha256", C.secret).update(ts + method + p + bs).digest("base64"), "OK-ACCESS-TIMESTAMP":ts, "OK-ACCESS-PASSPHRASE":C.pass, "Content-Type":"application/json" };
  if (C.demo) h["x-simulated-trading"] = "1";
  const r = await fetch(BASE + p, { method, headers:h, body:bs || undefined, signal:AbortSignal.timeout(20000) }); return r.json(); }
function lwStat() { const R = LWC.R, T = x => ({ star:true, side:x.side, t:x.t, e:x.e, sl:x.sl, x:x.x, xt:x.xt, why:x.why, ret:x.ret });
  return { only:true, starOk:LWC.R ? lwKnown() : null, st:(LWC.st && LWC.st.get(LWC.t4)) || null, cfg:C.lw, def:LWD, rng:LWR, pos:S.lw, t4:LWC.t4 || 0, cur:R && R.cur ? T(R.cur) : null, last:R ? R.last : null, tgt:R ? R.tgt : null, next:R ? R.next : null, atr:R ? R.atr : null, trades:R ? R.trades.slice(-6).map(T) : [], why:LWC.why }; }
function apiStatus() {
  const sl = s => ({ st:s.st, lg:s.lg, sl:s.sl, t:s.tSig + (s.ms || (s.st === "pat" ? M15 : H4)), due:s.due, ready:s.ready, bad:s.bad || null, skip:s.skip || null, done:S.done[s.id] || null, tag:s.tag || "", tp:s.tp || null, tf:s.tf || "" });
  const b = bnfDir(Date.now());
  return { ver:VERSION, mode:C.mode, demo:!!C.demo, on:C.on, lev:{ bnf:lev("bnf"), pat:lev("pat"), patx:lev("patx"), fab:lev("fab") }, dly:C.dly, dlyDef:DLYDEF, xo:C.xo, xoDef:XODEF, gpDef:GDEF, fltDef:FDEF, gpR:GPR, spR:SPR, gRvi:GRVI, guard:C.guard, guardDef:GUARDDEF,
    gst:(g => ({ streak:g.streak || 0, sst:g.sst || {}, base:g.base || null, baseAt:g.baseAt || 0, tin:g.tin || 0, eq:g.eq || null, eqAt:g.eqAt || 0, dd:g.dd == null ? null : g.dd, tripped:g.tripped || null, re:g.re || {}, last:(g.last || []).slice(0, 6) }))(S.guard || {}),
    xsig:{ patx:W.xsig.patx.slice(0, 5).map(sl), fab:W.xsig.fab.slice(0, 5).map(sl) }, xat:W.xat || 0, xprefs:UPF.at > 0, tg:!!(C.tg.token && C.tg.chat), pos:S.pos, chk:W.chk,
    bnf:b ? { t:b.t, side:b.side } : null, sig:W.sig.slice(0, 4).map(sl), psig:W.psig.filter(s => !s.skip).slice(0, 4).map(sl), log:S.log.slice(0, 15), now:Date.now(),
    pend:Object.values(S.pend || {}).map(P => ({ pid:P.pid, kind:P.kind, text:P.text, at:P.at, exp:P.exp })),
    gp:C.gp, gpos:Object.values(S.gpos || {}), gsig:(S.gsig || []).slice(0, 10), elog:(S.elog || []).slice(0, 60), gws:{ ok:GWS.ok, n:GWS.subs.size, since:GWS.since, last:GWS.last }, flt:C.flt, osc:W.osc || null, odir:oscDir(W.osc), lw:lwStat(), abx:abxStat(),
    str:Object.fromEntries([].concat(W.sig.slice(0, 4), W.psig.filter(s => !s.skip).slice(0, 4), W.xsig.patx.slice(0, 5), W.xsig.fab.slice(0, 5)).map(s => [s.st + (s.tSig + (s.ms || (s.st === "pat" ? M15 : H4))), sigStrength(s.st, s.lg, W.osc)])) }; }
let ordNoteAt = 0;
async function apiOrderNote(dev, path, body) {
  if (!/trade\/(order|close-position|order-algo)$/.test(path) || Date.now() - ordNoteAt < 1500) return; ordNoteAt = Date.now();
  const b = Array.isArray(body) ? body[0] : body || {}, what = /close-position/.test(path) ? "청산" : /order-algo/.test(path) ? "익절·손절 설정" : (b.side === "buy" ? "매수" : "매도") + " " + (b.ordType === "market" ? "시장가" : "지정가 " + (b.px || ""));
  await tg("🖐 [직접 주문] 차트(" + dev.name + "): " + (b.instId || "").replace("-USDT-SWAP", "") + " " + what + (b.sz ? " " + b.sz + "계약" : "") + (b.reduceOnly || /close/.test(path) ? " (정리)" : "")); }
function startApi() {
  const http = require("http");
  const srv = http.createServer(async (req, res) => {
    const o = req.headers.origin, H = { "Content-Type":"application/json", "Cache-Control":"no-store" };
    if (o && ORIGINS.includes(o)) Object.assign(H, { "Access-Control-Allow-Origin":o, "Access-Control-Allow-Headers":"Authorization, Content-Type", "Access-Control-Allow-Methods":"GET, POST, OPTIONS", "Vary":"Origin" });
    const send = (code, obj) => { res.writeHead(code, H); res.end(JSON.stringify(obj)); };
    if (req.method === "OPTIONS") { res.writeHead(204, H); return res.end(); }
    const u = new URL(req.url, "http://x"), p = u.pathname;
    let body = ""; if (req.method === "POST") { const lim = p === "/api/prefs" ? 2500000 : 50000; for await (const ch of req) { body += ch; if (body.length > lim) return send(413, { error:"too big" }); } }
    let d = {}; try { d = body ? JSON.parse(body) : {}; } catch (e) { return send(400, { error:"bad json" }); }
    try {
      if (p === "/api/ping") return send(200, { ok:true, ver:VERSION });
      if (p === "/api/pair" && req.method === "POST") {
        if (!C.tg.token || !C.tg.chat) return send(400, { error:"서버 봇에 텔레그램이 연결돼 있어야 해요 (dantabot web)" });
        for (const [k, v] of PAIR) if (Date.now() - v.at > 5 * 60e3) PAIR.delete(k);
        if (PAIR.size > 5) return send(429, { error:"연결 요청이 너무 많아요 — 잠시 뒤에" });
        const pid = crypto.randomBytes(12).toString("hex"), code = String(crypto.randomInt(100000, 999999)), name = String(d.name || "기기").slice(0, 20);
        PAIR.set(pid, { code, name, at:Date.now(), token:null });
        await tg("🔐 새 기기 연결 요청: '" + name + "'\n차트 화면의 코드가 " + code + " 와 같으면 승인하세요:\n/승인 " + code + "\n(5분 안에. 모르는 요청이면 무시)");
        return send(200, { pid, code }); }
      if (p.startsWith("/api/pair/")) { const v = PAIR.get(p.slice(10)); if (!v || Date.now() - v.at > 5 * 60e3) return send(200, { status:"expired" });
        if (!v.token) return send(200, { status:"wait" }); PAIR.delete(p.slice(10)); return send(200, { status:"ok", token:v.token, name:v.name }); }
      const dev = devOf(req); if (!dev) return send(401, { error:"이 기기는 서버에 연결 승인이 안 됐어요" });
      if (p === "/api/status") return send(200, apiStatus());
      if (p === "/api/lwtk" && +u.searchParams.get("from") > 0) { const a = Math.floor(+u.searchParams.get("from")), b = Math.floor(+u.searchParams.get("to")); if (!(b > a)) return send(400, { error:"기간이 이상해요" });      // 차트를 과거로 넘겼을 때
        try { const j = await (await fetch(BNF_ + "/fapi/v1/klines?symbol=BTCUSDT&interval=4h&limit=1500&startTime=" + a + "&endTime=" + b, { signal:AbortSignal.timeout(8000) })).json(); if (!Array.isArray(j)) throw new Error(); return send(200, { rows:j.map(x => [+x[0], +x[5], +x[9]]) }); } catch (e) { return send(502, { error:"체결 자료(바이낸스)를 못 받았어요" }); } }
      if (p === "/api/lwtk") return send(200, { t4:LWC.t4 || 0, rows:LWC.tk });      // 차트가 바이낸스에 직접 못 붙을 때 ★ 계산용 (공개 시세)
      if (p === "/api/lines") { if (req.method !== "POST") return send(200, lnOut()); try { return send(200, await lnApi(d, dev.name)); } catch (e) { return send(400, { error:e.message }); } }
      if (p === "/api/abs") {                     // 흡수 기록: 기록 프로그램의 답을 그대로 넘김 (여기서 읽거나 계산하지 않음)
        if (C.absrec === false) return send(200, { on:false, ev:[] });
        let r; try { r = await absAsk("/abs?sym=" + encodeURIComponent(u.searchParams.get("sym") || "") + "&sec=" + (+u.searchParams.get("sec") || 0) + "&from=" + (+u.searchParams.get("from") || 0)); } catch (e) { return send(503, { error:"서버의 흡수 기록 프로그램이 아직 안 켜졌어요" }); }
        r.on("error", () => { try { res.destroy(); } catch (e) {} }); res.writeHead(r.statusCode, H); return r.pipe(res); }
      if (p === "/api/confirm" && req.method === "POST") return send(200, { msg:await decide(String(d.pid || ""), d.act === "go" ? "go" : "no", "차트(" + dev.name + ")") });
      if (p === "/api/prefs") {                 // 차트 설정 연동 (PC·휴대폰 같은 설정) — 키·연결 정보는 안 받음
        const PF = path.join(DIR, "prefs.json"); let cur = {}; try { cur = JSON.parse(fs.readFileSync(PF, "utf8")); } catch (e) {}
        if (req.method === "POST" && d.items && typeof d.items === "object") { let ch = 0;
          for (const [k, it] of Object.entries(d.items)) { if (!/^okxchart_(P|ord|drawcfg|drawdef|draw_[A-Z0-9]{1,12})$/.test(k) || !it || typeof it.v !== "string" || it.v.length > 300000 || !(+it.at > 0)) continue;
            if (!cur[k] || +it.at > cur[k].at) { cur[k] = { v:it.v, at:+it.at, by:dev.name }; ch++; } }
          if (ch) { const js = JSON.stringify(cur); if (js.length > 2e6) return send(413, { error:"설정이 너무 커요" }); fs.writeFileSync(PF + ".tmp", js, { mode:0o600 }); fs.renameSync(PF + ".tmp", PF); } }
        return send(200, { items:cur, now:Date.now() }); }
      if (p === "/api/cfg" && req.method === "POST") { const ch = [];
        if (d.gp && typeof d.gp === "object") { const bad = gpCheck(d.gp); if (bad.length) return send(400, { error:"이격 설정을 저장하지 않았어요 — 범위를 벗어난 값: " + bad.join(", ") }); }
        if (d.lw && typeof d.lw === "object") { const nm = { lev:"배율", size:"거래당 증거금%", N:"회복 인정 봉 수", sl:"손절 ATR 배수", X:"이격 익절%" }, bad = Object.keys(LWR).filter(k => d.lw[k] != null && !(+d.lw[k] >= LWR[k][0] && +d.lw[k] <= LWR[k][1])).map(k => nm[k] + " " + d.lw[k] + " (" + LWR[k].join("~") + ")"); if (bad.length) return send(400, { error:"래리 4시간 설정을 저장하지 않았어요 — 범위를 벗어난 값: " + bad.join(", ") }); }
        if (["off", "alert", "confirm", "live"].includes(d.mode) && d.mode !== C.mode) { if (d.mode !== "off" && !C.key) return send(400, { error:"서버에 OKX 키가 없어요" }); C.mode = LASTMODE = d.mode; guardResumeCancel(); if (d.mode !== "off") { S.since = Date.now(); markOld(); guardReset(); } ch.push("모드 " + { off:"꺼짐", alert:"알림만", confirm:"확인 후 진입", live:"자동 주문" }[d.mode]); }
        const xs = st => { S.xsince = S.xsince || {}; S.xsince[st] = Date.now(); saveSt(); };          // 켜거나 조건 바꾸기 전 신호로는 안 들어감
        for (const st of ["bnf", "pat", "patx", "fab"]) { if (d.lev && +d.lev[st] >= 1 && +d.lev[st] <= 50 && Math.round(+d.lev[st]) !== lev(st)) { C.lev[st] = Math.round(+d.lev[st]); ch.push(NM[st] + " " + C.lev[st] + "배"); }
          if (d.on && typeof d.on[st] === "boolean" && d.on[st] !== !!C.on[st]) { C.on[st] = d.on[st]; if (S.guard && S.guard.re) delete S.guard.re[st]; if (d.on[st]) { xs(st); if (S.guard && S.guard.sst) S.guard.sst[st] = 0; } ch.push(NM[st] + (d.on[st] ? " 켬" : " 끔")); } }
        let abN = null; if (d.abx && typeof d.abx === "object") { try { abN = abxClean(d.abx); } catch (e) { return send(400, { error:e.message }); } }      // 🧲 흡수 역추세
        if (abN && JSON.stringify(abN) !== JSON.stringify(C.abx)) { C.abx = abN; ch.push("흡수 역추세 설정 (" + abxTxt(abN) + ")"); }
        if (d.on && typeof d.on.abs === "boolean" && d.on.abs !== !!C.on.abs) { C.on.abs = d.on.abs; if (S.guard && S.guard.re) delete S.guard.re.abs; if (d.on.abs) { xs("abs"); if (S.guard && S.guard.sst) S.guard.sst.abs = 0; if (C.absrec === false || !ABSR.p) { C.absrec = true; absStart(); } } ch.push("흡수 역추세 자동 진입" + (d.on.abs ? " 켬 — " + abxTxt(C.abx) : " 끔 (열린 포지션은 계속 관리)")); gWsSync(); }
        if (d.on && typeof d.on.lw === "boolean" && d.on.lw !== !!C.on.lw) { C.on.lw = d.on.lw; if (S.guard && S.guard.re) delete S.guard.re.lw; if (d.on.lw) { xs("lw"); if (S.guard && S.guard.sst) S.guard.sst.lw = 0; } ch.push(NM.lw + " 자동 진입" + (d.on.lw ? " 켬" : " 끔 (열린 포지션 청산은 계속 관리)")); }
        if (d.lw && typeof d.lw === "object") { const o = C.lw, bf = JSON.stringify(o); if (typeof d.lw.sig === "boolean") o.sig = d.lw.sig;
          for (const k of ["lev", "size", "N", "sl", "X"]) if (d.lw[k] != null) o[k] = k === "lev" || k === "N" ? Math.round(+d.lw[k]) : +d.lw[k];
          if (JSON.stringify(o) !== bf) ch.push(NM.lw + " (신호 알림 " + (o.sig ? "켬" : "끔") + " · 잔고 " + o.size + "% × " + o.lev + "배 · 손절 ATR " + o.sl + "배 · 이격 익절 " + o.X + "% · 회복 " + o.N + "봉)"); }
        if (d.dly && typeof d.dly === "object") for (const st of ["bnf", "pat"]) { if (d.dly[st] == null || !(+d.dly[st] >= 0 && +d.dly[st] <= 50)) continue; const v = clampD(d.dly[st]);
          if (v !== clampD(C.dly[st])) { C.dly[st] = v; W.re = true; xs(st); ch.push(NM[st] + " 신호 뒤 " + v + "봉 기다림"); } }
        if (d.xo && typeof d.xo === "object") for (const st of ["patx", "fab"]) { const x = d.xo[st], o = C.xo[st]; if (!x || typeof x !== "object") continue; const bf = JSON.stringify(o);
          if (XTF[x.tf]) o.tf = x.tf; if (x.dly != null && +x.dly >= 0 && +x.dly <= 50) o.dly = clampD(x.dly); if (["sig", "none"].includes(x.tp)) o.tp = x.tp;
          if (["off", "sig", "zero"].includes(x.rvi)) o.rvi = x.rvi; if (typeof x.adx === "boolean") o.adx = x.adx;
          if (JSON.stringify(o) !== bf) { xs(st); ch.push(NM[st] + " " + TFKO[o.tf] + " · 신호 뒤 " + o.dly + "봉 · 익절 " + (o.tp === "none" ? "안 걸기(직접 정리)" : "신호 목표가") +
            " · 4H RVI " + ({ off:"필터 끔", sig:"시그널선 같은 방향만", zero:"0선 같은 방향만" }[o.rvi]) + (o.adx ? " · 1H ADX 20↑만" : "")); } }
        if (d.guard && typeof d.guard === "object") { const G2 = C.guard, x = d.guard, bf = JSON.stringify(G2);          // 🛑 안전장치 설정
          if (typeof x.on === "boolean") G2.on = x.on; if (x.n != null && +x.n >= 1 && +x.n <= 20) G2.n = Math.round(+x.n); if (["all", "st"].includes(x.scope)) G2.scope = x.scope;
          if (typeof x.lossOn === "boolean") G2.lossOn = x.lossOn; if (x.loss != null && +x.loss >= 1 && +x.loss <= 90) G2.loss = +x.loss;
          if (typeof x.re === "boolean") G2.re = x.re; if (x.reH != null && +x.reH >= 0.5 && +x.reH <= 48) G2.reH = +x.reH; if (x.reStep != null && +x.reStep >= 0 && +x.reStep <= 24) G2.reStep = +x.reStep;
          if (G2.re === false) guardResumeCancel();
          if (JSON.stringify(G2) !== bf) ch.push((G2.re ? "자동 재시작 " + G2.reH + "시간 +" + G2.reStep + "시간씩 · " : "자동 재시작 끔 · ") + "안전장치 (연속 손절 " + (G2.on ? G2.n + "번 → " + (G2.scope === "st" ? "그 전략만 끔" : "전체 멈춤") : "끔") + " · 손실 " + (G2.lossOn ? G2.loss + "% → 멈춤" : "끔") + ")"); }
        if (d.guardResumeCancel) { guardResumeCancel(); ch.push("자동 재시작 예약 취소 (계속 꺼 둠)"); }
        if (d.guardRebase) { S.guard = Object.assign(S.guard || {}, { base:null, baseAt:0, tin:0, tinAt:0 }); saveSt(); ch.push("안전장치 기준 잔고를 지금으로 다시 잡음"); }
        if (d.on && typeof d.on.gap === "boolean" && d.on.gap !== !!C.on.gap) { C.on.gap = d.on.gap; if (S.guard && S.guard.re) delete S.guard.re.gap; if (d.on.gap && S.guard && S.guard.sst) S.guard.sst.gap = 0; ch.push("이격 전략 " + (d.on.gap ? "켬" : "끔")); }
        if (d.flt && typeof d.flt === "object") { const F = C.flt, bf = JSON.stringify(F);
          for (const k of ["bnfCci", "patAdx", "rviAlert"]) if (typeof d.flt[k] === "boolean") F[k] = d.flt[k];
          if (["sig", "zero", "off"].includes(d.flt.patRvi)) F.patRvi = d.flt.patRvi;
          if (JSON.stringify(F) !== bf) ch.push("신호 강도 필터 (BNF 4H CCI " + (F.bnfCci ? "켬" : "끔") + " · 패트릭 4H RVI " + ({ sig:"시그널선", zero:"0선", off:"끔" }[F.patRvi]) + (F.patAdx ? " + 1H ADX" : "") + ")"); }
        if (d.gp && typeof d.gp === "object") { const g = d.gp, o = C.gp, num = (v, a, b) => { v = +v; return v >= a && v <= b ? v : null; }; const bf = JSON.stringify(o);
          if (num(g.lev, GPR.lev[0], GPR.lev[1]) != null) o.lev = Math.round(+g.lev); if (num(g.size, GPR.size[0], GPR.size[1]) != null) o.size = +g.size; if (num(g.maxPos, GPR.maxPos[0], GPR.maxPos[1]) != null) o.maxPos = Math.round(+g.maxPos);   // 범위는 GPR 하나로 (예전엔 배율 20 고정이라 50배가 조용히 무시됨)
          if (typeof g.coins === "string") o.coins = g.coins.toUpperCase().replace(/[^A-Z0-9 ,]/g, "").slice(0, 400);
          if (g.flt && typeof g.flt === "object") for (const fk of ["trend", "btc", "slow", "anyTrend", "rv"]) if (typeof g.flt[fk] === "boolean") o.flt[fk] = g.flt[fk];
          for (const k of Object.keys(GTF)) { const t = g.tf && g.tf[k]; if (!t) continue; const q = o.tf[k];
            if (typeof t.on === "boolean") q.on = t.on; if (num(t.X, GPR.X[0], GPR.X[1]) != null) q.X = +t.X; if (num(t.add, GPR.add[0], GPR.add[1]) != null) q.add = +t.add; if (num(t.tp, GPR.tp[0], GPR.tp[1]) != null) q.tp = +t.tp;
            if (["margin", "price", "dev"].includes(t.slm)) q.slm = t.slm; if (num(t.slv, GPR.slv[0], GPR.slv[1]) != null) q.slv = +t.slv; }
          if (g.cx && typeof g.cx === "object") o.cx = cxClean(g.cx);
          if (g.sp && typeof g.sp === "object") { const w0 = o.sp, n = {}; if (typeof g.sp.on === "boolean") n.on = g.sp.on; if (g.sp.wv && Array.isArray(g.sp.w)) { n.w = g.sp.w.map(Number); n.wv = 1; } for (const k of ["hf", "h", "be", "bl"]) if (g.sp[k] != null && g.sp[k] !== "") n[k] = +g.sp[k]; n.tf = {}; for (const k of Object.keys(GTF)) { n.tf[k] = Object.assign({}, w0.tf[k]); for (const q of ["a2", "a3", "sl", "t1", "t2", "t3"]) if (g.sp.tf && g.sp.tf[k] && g.sp.tf[k][q] != null && g.sp.tf[k][q] !== "") n.tf[k][q] = +g.sp.tf[k][q]; } o.sp = spMerge(Object.assign({}, w0, n)); }
          if (JSON.stringify(o) !== bf) ch.push("이격 설정 (" + Object.keys(GTF).filter(k => o.tf[k].on).map(k => k + " " + o.tf[k].X + "%·" + (o.sp.on ? "3번 분할(" + o.sp.w.join("/") + "% · " + g3Txt(k, o.tf[k].X) + ")" : gSlTxt(o.tf[k]))).join(", ") + " · " + o.lev + "배 · 잔고 " + o.size + "% · 동시 " + o.maxPos + " · 코인 " + gCoins().length + "개" + (Object.keys(o.cx || {}).length ? " (코인별: " + cxTxt(o.cx) + ")" : "") + " · 필터 " + (o.flt.rv ? ["btc", "slow"] : ["trend", "btc", "slow"]).filter(k => o.flt[k]).length + "/" + (o.flt.rv ? 2 : 3) + " · RVI " + (o.flt.rv ? "켬" : "끔") + (o.flt.anyTrend && !o.flt.rv ? " · 추세 방향 상관없이" : "") + ")"); }
        if (ch.length) { saveCfg(); await note("차트(" + dev.name + ")에서 바꿈: " + ch.join(" · ")); }
        return send(200, apiStatus()); }
      if (p === "/api/okx" && req.method === "POST") {
        const m = String(d.method || "").toUpperCase(), path = String(d.path || ""), base = path.split("?")[0];
        if (!ALLOW[m] || !ALLOW[m].includes(base)) return send(403, { code:"403", msg:"서버가 허용하지 않은 기능이에요 (" + m + " " + base + ")", data:[] });
        if (base === "/api/v5/asset/transfer") { const b = d.body || {}; if (!["6", "18"].includes(String(b.from)) || !["6", "18"].includes(String(b.to)) || (b.type && String(b.type) !== "0") || b.subAcct) return send(403, { code:"403", msg:"내 계정 안 이동(자금↔거래)만 돼요", data:[] }); }
        if (!C.key) return send(400, { code:"400", msg:"서버에 OKX 키가 없어요 (dantabot web)", data:[] });
        const j = await privRaw(m, path, d.body || null);
        if (m === "POST" && j && j.code === "0") apiOrderNote(dev, base, d.body).catch(() => {});
        return send(200, j); }
      return send(404, { error:"not found" });
    } catch (e) { return send(500, { code:"500", msg:"서버 오류 — " + e.message, data:[] }); } });
  setInterval(() => { if (Object.keys(S.pend || {}).length) return tgPoll(); for (const v of PAIR.values()) if (!v.token && Date.now() - v.at < 5 * 60e3) return tgPoll(); }, 3000);   // 연결 승인·[진입][패스] 기다리는 동안은 3초마다   // 연결 승인 기다리는 동안은 텔레그램을 3초마다 확인
  srv.listen(API_PORT, "127.0.0.1", () => out("차트 연결 통로 열림 (127.0.0.1:" + API_PORT + ")"));
  srv.on("error", e => out("차트 연결 통로 오류: " + e.message)); }
function approve(code) { for (const [k, v] of PAIR) if (v.code === code && Date.now() - v.at <= 5 * 60e3 && !v.token) {
    const t = crypto.randomBytes(32).toString("hex"); C.dev = C.dev || {}; C.dev[hashT(t)] = { name:v.name, at:Date.now() }; saveCfg(); v.token = t; return v.name; } return null; }

// ---------- 흡수 24시간 기록 (분리된 프로그램을 켜 주기만 함) ----------
//  기록 프로그램(absrec.js)은 따로 도는 프로세스: 메모리 한도·낮은 우선순위 · 멈추거나 오류가 나도 매매는 그대로, 잠시 뒤 다시 켬 · API 키는 넘기지 않음
const ABSREC_SRC = "// ====================================================================\n// 흡수 24시간 기록 — 매매 봇과 분리된 프로그램 (봇이 켜 주기만 함 · 멈춰도 매매는 그대로)\n//  OKX 공개 체결만 받음 → API 키를 읽지 않고, 주문도 내지 않음 · 외부 패키지 없음\n//  판정 방법은 차트(src/app.js 의 ABS)와 같음: 15초·1분·5분 봉마다 평소의 몇 배로 시장가가 몰렸는데 가격이 안 간 봉\n//  민감도 2배부터 모두 적어 두고, 화면에서 설정(3배 등)에 맞게 거름\n// ====================================================================\n\"use strict\";\nconst fs = require(\"fs\"), path = require(\"path\"), http = require(\"http\");\ntry { require(\"dns\").setDefaultResultOrder(\"ipv4first\"); require(\"net\").setDefaultAutoSelectFamily(false); } catch (e) {}\nconst DIR = process.env.ABS_DIR || path.join(__dirname), PORT = +process.env.ABS_PORT || 8788;\nconst REST = process.env.OKX_BASE || \"https://www.okx.com\", WSU = process.env.OKX_WS || \"wss://ws.okx.com:8443/ws/v5/public\";\nconst COINS = (process.env.ABS_COINS || \"BTC ETH SOL XRP DOGE BNB LTC LINK AAVE SUI NEAR UNI HYPE ZEC PEPE\").split(/[ ,]+/).filter(Boolean);\nconst SECS = [15, 60, 300], KMIN = 2, KSAME = 3, KEEPB = 130, GAPMAX = 60000, SENDMAX = 20000, DISKMAX = 1e9;\nconst sleep = ms => new Promise(r => setTimeout(r, ms)), out = s => console.log(\"[흡수 기록] \" + s);\nconst med = a => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };\nconst niceBin = px => { const raw = px * 0.0002, p = Math.pow(10, Math.floor(Math.log10(raw))); return [1, 2, 5, 10].map(m => m * p).find(v => v >= raw) || raw; };\nconst r6 = x => Number.isFinite(x) ? +x.toPrecision(7) : 0;\n\n// ---------- 판정 (코인 하나) ----------\nclass Coin {\n  constructor(sym, ct, onEvent) { this.sym = sym; this.ct = ct; this.onEvent = onEvent; this.last = 0; this.cov = Infinity; this.ts = 0; this.B = { 15:[], 60:[], 300:[] }; this.busy = false; this.q = []; this.holes = 0; this.n = 0; }\n  // 체결 하나 (번호 순서대로) · cov: 이 시각부터 지금까지 체결이 빠짐없음\n  trade(ts, px, q, side) { this.n++; if (ts > this.ts) this.ts = ts;\n    for (const sec of SECS) { const M = sec * 1000, bt = Math.floor(ts / M) * M, L = this.B[sec]; let c = L[L.length - 1];\n      if (!c || bt > c.t) { if (c) this.judge(sec, L.length - 1); c = { t:bt, o:px, h:px, l:px, c:px, bv:0, sv:0, bin:niceBin(px), bins:{} }; L.push(c); if (L.length > KEEPB) L.shift(); }\n      else if (bt < c.t) continue;\n      if (px > c.h) c.h = px; if (px < c.l) c.l = px; c.c = px; if (side > 0) c.bv += q; else c.sv += q;\n      const k = Math.floor(px / c.bin), b = c.bins[k] || (c.bins[k] = [0, 0]); b[side > 0 ? 0 : 1] += q; } }\n  judge(sec, i) { const L = this.B[sec], b = L[i]; if (b.done) return; b.done = 1; b.f = this.cov <= b.t ? 1 : 0; const bins = b.bins; b.bins = null; if (!b.f) return;\n    const pv = L.slice(Math.max(0, i - 30), i), P = pv.filter(v => v.f && v.bv + v.sv > 0); if (P.length < 15) return;\n    const mD = med(P.map(v => Math.abs(v.bv - v.sv))), mV = med(P.map(v => v.bv + v.sv)), mR = med(P.map(v => v.h - v.l)) || b.bin;\n    const d = b.bv - b.sv, k = mD > 0 ? Math.abs(d) / mD : 0, res = Math.sign(d) * (b.c - b.o) / mR; if (!(k >= KMIN && res <= 0.1 && b.bv + b.sv >= mV)) return;\n    const top = d > 0, loc = pv.length >= 5 && (top ? b.h >= Math.max(...pv.map(v => v.h)) : b.l <= Math.min(...pv.map(v => v.l)));\n    let zq = 0, lvl = top ? b.h : b.l, best = -1; const rg = b.h - b.l, edge = top ? b.l + 0.7 * rg : b.l + 0.3 * rg;\n    for (const kk in bins) { const p = (+kk + 0.5) * b.bin, qq = top ? bins[kk][0] : bins[kk][1]; if (top ? p >= edge : p <= edge) { zq += qq; if (qq > best) { best = qq; lvl = p; } } }\n    let same = 1; for (let j = Math.max(0, i - 120); j < i; j++) { const e = L[j].e; if (e && e[1] >= KSAME && (e[0] > 0) === top && Math.abs(e[2] / lvl - 1) <= 0.0015) same++; }\n    b.e = [top ? 1 : -1, k, lvl];\n    this.onEvent(this.sym, sec, [b.t, top ? 1 : -1, r6(k), r6(lvl), r6(zq), r6(res), loc ? 1 : 0, same, r6(d), b.h, b.l, P.length]); }\n  // 빠진 체결이 있어 더는 이어지지 않음 → 지금부터 다시 (봉이 다 찰 때까지 그 봉은 판정 안 함)\n  hole(ts) { this.holes++; this.cov = ts; }\n  save() { return { last:this.last, cov:this.cov === Infinity ? 0 : this.cov, ts:this.ts, B:this.B }; }\n  load(s) { if (!s || !(s.last > 0) || !s.B || Date.now() - s.ts > 4 * 3600e3) return; this.last = s.last; this.cov = s.cov || Infinity; this.ts = s.ts; for (const k of SECS) if (Array.isArray(s.B[k])) this.B[k] = s.B[k]; }\n}\n\n// ---------- 저장: 코인_판정봉_달.jsonl 에 한 줄씩 덧붙임 ----------\nconst mon = t => new Date(t).toISOString().slice(0, 7), fileOf = (sym, sec, m) => path.join(DIR, sym + \"_\" + sec + \"_\" + m + \".jsonl\");\nconst LASTW = {};                                     // 이미 적은 마지막 시각 — 다시 켜져서 같은 체결을 또 읽어도 두 번 안 적음\nconst filesOf = (sym, sec) => fs.readdirSync(DIR).filter(f => f.startsWith(sym + \"_\" + sec + \"_\") && f.endsWith(\".jsonl\")).sort();\nfunction lastWritten(sym, sec) { const f = filesOf(sym, sec).pop(); if (!f) return 0; const L = fs.readFileSync(path.join(DIR, f), \"utf8\").split(\"\\n\"); for (let i = L.length - 1; i >= 0; i--) { try { const a = JSON.parse(L[i]); if (a[0] > 0) return a[0]; } catch (e) {} } return 0; }\nlet bufW = {}, wrote = 0;\nfunction record(sym, sec, a) { const k = sym + \"|\" + sec; if (a[0] <= (LASTW[k] || 0)) return; LASTW[k] = a[0]; const f = fileOf(sym, sec, mon(a[0])); (bufW[f] = bufW[f] || []).push(JSON.stringify(a)); wrote++;\n  if (process.send && process.connected && Date.now() - a[0] - sec * 1000 < 20e3) try { process.send({ t:\"ev\", sym, sec, a }); } catch (e) {} }      // 방금 끝난 봉이면 봇에도 바로 알림 (자동 진입용)\nfunction flush() { const B = bufW; bufW = {}; for (const f in B) { try { fs.appendFileSync(f, B[f].join(\"\\n\") + \"\\n\", { mode:0o600 }); } catch (e) { out(\"저장 실패 — \" + e.message); } } }\nfunction diskTrim() { try { let L = fs.readdirSync(DIR).filter(f => f.endsWith(\".jsonl\")).map(f => ({ f, m:f.slice(-13, -6), s:fs.statSync(path.join(DIR, f)).size })), t = L.reduce((a, x) => a + x.s, 0); if (t <= DISKMAX) return t;\n    L.sort((a, b) => a.m < b.m ? -1 : 1); const now = mon(Date.now()); for (const x of L) { if (t <= DISKMAX * 0.9 || x.m === now) break; fs.unlinkSync(path.join(DIR, x.f)); t -= x.s; } return t; } catch (e) { return 0; } }\n\n// ---------- 빠진 체결 채우기 (OKX 지난 체결 · 체결 번호가 연속이라 빈 곳을 정확히 앎) ----------\nlet slot = 0; const pace = async () => { const now = Date.now(); slot = Math.max(now, slot + 130); if (slot > now) await sleep(slot - now); };      // 모든 코인 합쳐 초당 8번까지 (OKX 한도의 80%)\nasync function page(sym, after) { for (let i = 0; i < 4; i++) { await pace(); try { const r = await fetch(REST + \"/api/v5/market/history-trades?instId=\" + sym + \"-USDT-SWAP&type=1&limit=100&after=\" + after, { signal:AbortSignal.timeout(10000) }), j = await r.json(); if (j.code === \"0\" && Array.isArray(j.data)) return j.data; } catch (e) {} await sleep(800 * (i + 1)); } return null; }\nasync function between(sym, a, b) {                   // 체결 번호 a~b 를 모두 → [{id,ts,px,sz,side}] / 못 받으면 null\n  if (b < a) return []; if (b - a + 1 > GAPMAX) return null; const M = new Map(), tops = []; for (let t = b + 1; t > a; t -= 100) tops.push(t);\n  let bad = false; const work = async () => { while (tops.length && !bad) { const d = await page(sym, tops.shift()); if (!d) { bad = true; return; } for (const t of d) { const id = +t.tradeId; if (id >= a && id <= b) M.set(id, t); } } };\n  await Promise.all([work(), work(), work(), work()]); if (bad || M.size < (b - a + 1) * 0.98) return null;\n  return [...M.keys()].sort((x, y) => x - y).map(id => { const t = M.get(id); return [id, +t.ts, +t.px, +t.sz, t.side === \"buy\" ? 1 : -1]; }); }\n\n// ---------- 실시간 체결 ----------\nconst C = {}, NET = { ws:null, ok:false, last:0, tries:0, since:0, drops:0 };\nfunction onTrade(c, id, cnt, ts, px, sz, side) {\n  if (c.busy) { c.q.push([id, cnt, ts, px, sz, side]); return; }\n  if (id <= c.last) return; const lo = id - cnt + 1;\n  if (!c.last) { c.cov = ts; } else if (lo > c.last + 1) { c.busy = true; c.q = [[id, cnt, ts, px, sz, side]]; fill(c, c.last + 1, lo - 1); return; }\n  c.last = id; c.trade(ts, px, sz * c.ct, side); }\nasync function fill(c, a, b) { let L = null; try { L = await between(c.sym, a, b); } catch (e) {}\n  if (L) { for (const [id, ts, px, sz, sd] of L) { c.last = id; c.trade(ts, px, sz * c.ct, sd); } c.last = b; }\n  else { const n = c.q[0]; c.hole(n[2]); c.last = n[0] - n[1]; }\n  const q = c.q; c.q = []; c.busy = false; for (let i = 0; i < q.length; i++) onTrade(c, ...q[i]); }\nfunction connect() { let ws; try { ws = new WebSocket(WSU); } catch (e) { out(\"이 Node 버전은 실시간 연결을 못 해요 (22 이상 필요) — 기록을 멈춰요\"); process.exit(3); } NET.ws = ws;\n  ws.onopen = () => { NET.ok = true; NET.tries = 0; NET.last = NET.since = Date.now(); ws.send(JSON.stringify({ op:\"subscribe\", args:Object.keys(C).map(s => ({ channel:\"trades\", instId:s + \"-USDT-SWAP\" })) })); };\n  ws.onmessage = ev => { NET.last = Date.now(); if (typeof ev.data !== \"string\" || ev.data === \"pong\") return; let m; try { m = JSON.parse(ev.data); } catch (e) { return; } if (!m.data || !m.arg || m.arg.channel !== \"trades\") return;\n    const c = C[String(m.arg.instId).split(\"-\")[0]]; if (!c) return; const D = m.data.length > 1 ? m.data.slice().sort((x, y) => +x.tradeId - +y.tradeId) : m.data; for (const t of D) onTrade(c, +t.tradeId, +(t.count || 1), +t.ts, +t.px, +t.sz, t.side === \"buy\" ? 1 : -1); };\n  ws.onclose = () => { if (NET.ws !== ws) return; NET.ws = null; if (NET.ok) NET.drops++; NET.ok = false; NET.tries++; setTimeout(connect, Math.min(30e3, 1000 * NET.tries * 2)); };\n  ws.onerror = () => { try { ws.close(); } catch (e) {} }; }\n\n// ---------- 차트에 보내기 (이 컴퓨터 안에서만 열림 → 봇이 승인된 기기에만 전달) ----------\nfunction stat() { const L = Object.values(C); return { ok:NET.ok, since:START, drops:NET.drops, holes:L.reduce((a, c) => a + c.holes, 0), trades:L.reduce((a, c) => a + c.n, 0), wrote, mem:Math.round(process.memoryUsage().rss / 1e6), disk:DISK, late:L.filter(c => c.busy).map(c => c.sym) }; }\nasync function rows(sym, sec, from) { flush(); const m0 = from > 0 ? mon(from) : \"\"; let o = [];\n  for (const f of filesOf(sym, sec).filter(f => f.slice(-13, -6) >= m0)) { const t = await fs.promises.readFile(path.join(DIR, f), \"utf8\"); for (const l of t.split(\"\\n\")) if (l && +l.slice(1, l.indexOf(\",\")) >= from) o.push(l); }\n  if (o.length > SENDMAX) o = o.slice(-SENDMAX); return o; }\nfunction serve() { const s = http.createServer(async (q, r) => { const u = new URL(q.url, \"http://x\"), send = (c, t) => { r.writeHead(c, { \"Content-Type\":\"application/json\" }); r.end(t); };\n    try { if (u.pathname === \"/st\") return send(200, JSON.stringify(stat()));\n      if (u.pathname !== \"/abs\") return send(404, '{\"error\":\"not found\"}');\n      const sym = String(u.searchParams.get(\"sym\") || \"\"), sec = +u.searchParams.get(\"sec\"), from = Math.max(0, +u.searchParams.get(\"from\") || 0);\n      if (!/^[A-Z0-9]{1,12}$/.test(sym) || !SECS.includes(sec)) return send(400, '{\"error\":\"코인이나 판정 봉이 이상해요\"}');\n      const c = C[sym], L = c ? await rows(sym, sec, from) : []; send(200, '{\"on\":' + !!c + ',\"ok\":' + (NET.ok && !!c) + ',\"since\":' + START + ',\"warm\":' + (c ? Math.min(15, c.B[sec].filter(b => b.f).length) : 0) + ',\"ev\":[' + L.join(\",\") + \"]}\");\n    } catch (e) { send(500, JSON.stringify({ error:e.message })); } });\n  s.on(\"error\", e => { out(\"차트 전달 통로를 못 열었어요 — \" + e.message); process.exit(4); }); s.listen(PORT, \"127.0.0.1\"); }\n\n// ---------- 실행 ----------\nconst START = Date.now(), STF = path.join(DIR, \"state.json\"); let DISK = 0;\nfunction saveState() { try { const o = { v:1, at:Date.now(), c:{} }; for (const s in C) if (C[s].last && !C[s].busy) o.c[s] = C[s].save(); else if (OLD[s]) o.c[s] = OLD[s]; fs.writeFileSync(STF + \".tmp\", JSON.stringify(o), { mode:0o600 }); fs.renameSync(STF + \".tmp\", STF); OLD = JSON.parse(JSON.stringify(o.c)); } catch (e) { out(\"상태 저장 실패 — \" + e.message); } }\nlet OLD = {};\nasync function main() {\n  fs.mkdirSync(DIR, { recursive:true, mode:0o700 }); if (typeof WebSocket === \"undefined\") { out(\"이 Node 버전은 실시간 연결을 못 해요 (22 이상 필요) — 기록을 멈춰요\"); process.exit(3); }\n  let ct = null; for (let i = 0; !ct; i++) { try { const j = await (await fetch(REST + \"/api/v5/public/instruments?instType=SWAP\", { signal:AbortSignal.timeout(15000) })).json(); if (j.code === \"0\") ct = Object.fromEntries(j.data.map(x => [x.instId, +x.ctVal])); } catch (e) {} if (!ct) { if (i === 2) out(\"OKX에서 코인 정보를 아직 못 받았어요 — 계속 다시 시도해요\"); await sleep(Math.min(60e3, 3000 * (i + 1))); } }\n  try { const o = JSON.parse(fs.readFileSync(STF, \"utf8\")); if (o.v === 1) OLD = o.c || {}; } catch (e) {}\n  for (const s of COINS) { const v = ct[s + \"-USDT-SWAP\"]; if (!(v > 0)) continue; for (const k of SECS) LASTW[s + \"|\" + k] = lastWritten(s, k); C[s] = new Coin(s, v, record); C[s].load(OLD[s]); }\n  DISK = diskTrim(); serve(); connect(); out(\"시작 · 코인 \" + Object.keys(C).length + \"개 · 이어 받기 \" + Object.values(C).filter(c => c.last).length + \"개\");\n  setInterval(flush, 5000); setInterval(saveState, 5 * 60e3); setInterval(() => { DISK = diskTrim(); }, 6 * 3600e3);\n  setInterval(() => { const w = NET.ws; if (!w || !NET.ok) return; try { w.send(\"ping\"); } catch (e) {} if (Date.now() - NET.last > 60e3) { try { w.close(); } catch (e) {} } }, 20e3);\n  const bye = () => { flush(); saveState(); process.exit(0); }; process.on(\"SIGTERM\", bye); process.on(\"SIGINT\", bye); process.on(\"disconnect\", bye); }\nif (require.main === module) main().catch(e => { out(\"오류 — \" + e.message); process.exit(1); });\nmodule.exports = { Coin, between, niceBin, SECS };\n", ABSR = { p:null, fails:0, at:0, t:null, why:"" }, ABS_PORT = +process.env.ABS_PORT || 8788, ABS_DIR = path.join(DIR, "abs");
function absStart() { clearTimeout(ABSR.t); if (C.absrec === false || ABSR.p || !ABSREC_SRC) return;
  try { fs.mkdirSync(ABS_DIR, { recursive:true, mode:0o700 }); const f = path.join(ABS_DIR, "absrec.js"); fs.writeFileSync(f, ABSREC_SRC, { mode:0o600 });
    const env = { PATH:process.env.PATH || "", ABS_DIR, ABS_PORT:String(ABS_PORT) }; for (const k of ["OKX_BASE", "OKX_WS", "ABS_COINS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "NODE_OPTIONS"]) if (process.env[k]) env[k] = process.env[k];
    const p = ABSR.p = require("child_process").spawn(process.execPath, ["--max-old-space-size=160", f], { cwd:ABS_DIR, env, stdio:["ignore", "inherit", "inherit", "ipc"] }); ABSR.at = Date.now();
    try { require("os").setPriority(p.pid, 10); } catch (e) {}                      // 바쁠 때 매매 봇이 먼저
    let done = false; const end = why => { if (done) return; done = true; if (ABSR.p === p) ABSR.p = null; if (C.absrec === false) return; ABSR.why = why; if (Date.now() - ABSR.at > 10 * 60e3) ABSR.fails = 0; ABSR.fails++;
      const w = why === "코드 3" ? 6 * 3600e3 : Math.min(30 * 60e3, 15e3 * Math.pow(2, ABSR.fails - 1)); out("흡수 기록 프로그램이 멈췄어요 (" + why + ") · " + Math.round(w / 1000) + "초 뒤 다시 켜요 · 매매에는 영향 없어요"); ABSR.t = setTimeout(absStart, w); ABSR.t.unref(); };
    p.on("message", m => { if (m && m.t === "ev") aSig(m); });                      // 방금 생긴 흡수 → 자동 진입 확인
    p.on("error", e => end(e.message)); p.on("exit", (c, sg) => end(sg ? "신호 " + sg : "코드 " + c)); }
  catch (e) { ABSR.p = null; out("흡수 기록 프로그램을 못 켰어요 — " + e.message + " · 매매에는 영향 없어요"); ABSR.t = setTimeout(absStart, 30 * 60e3); ABSR.t.unref(); } }
function absStop() { clearTimeout(ABSR.t); const p = ABSR.p; ABSR.p = null; if (p) { try { p.kill("SIGTERM"); } catch (e) {} } }
const absAsk = q => new Promise((res, rej) => { const r = require("http").get({ host:"127.0.0.1", port:ABS_PORT, path:q, timeout:8000 }, res); r.on("timeout", () => r.destroy(new Error("응답이 없어요"))); r.on("error", rej); });
async function absText() { if (C.absrec === false) return "📒 흡수 24시간 기록: 꺼짐 (켜려면 /흡수켬)";
  try { const r = await absAsk("/st"); let t = ""; for await (const c of r) t += c; const j = JSON.parse(t), h = (Date.now() - j.since) / 36e5;
    return "📒 흡수 24시간 기록: " + (j.ok ? "켜짐" : "OKX 다시 연결 중") + " · 켠 지 " + (h < 48 ? h.toFixed(1) + "시간" : (h / 24).toFixed(1) + "일") + "\n체결 " + j.trades.toLocaleString() + "건 확인 · 이번에 켠 뒤 적은 흡수(2배↑) " + j.wrote.toLocaleString() + "개\n끊김 " + j.drops + "번 · 못 채운 빈 구간 " + j.holes + "번 · 메모리 " + j.mem + "MB · 저장 " + (j.disk / 1e6).toFixed(1) + "MB\n끄려면 /흡수끔 (매매와 상관없어요)"; }
  catch (e) { return "📒 흡수 24시간 기록: 지금 안 돌고 있어요" + (ABSR.why === "코드 3" ? " (서버 Node 버전이 22보다 낮아요 — 업데이트가 필요해요)" : ABSR.why ? " (" + ABSR.why + ")" : "") + " · 잠시 뒤 저절로 다시 켜요 (매매에는 영향 없어요)"; } }

// ---------- 실행 ----------
async function run() {
  startApi(); syncTime().catch(() => {}).then(() => { lnBoot().catch(() => {}); lnPoll(); setInterval(() => lnPoll(), 5000); setInterval(() => aLoop(), 3000); });       // 선 알림·주문은 다른 전략이 자료를 받는 동안에도 바로 지켜봄
  setTimeout(absStart, 8000);            // 매매 봇이 먼저 자리 잡은 뒤에
  out("단타 자동 주문 봇 시작 (" + VERSION + ") · 모드 " + C.mode + " · " + (C.demo ? "모의투자" : "실거래"));
  if (!S.since) { S.since = Date.now(); saveSt(); }
  await syncTime(); setInterval(syncTime, 6 * 36e5);
  await tick(true); markOldIfFirst();
  await tg("▶️ 봇 시작 · 모드 " + ({ off:"꺼짐", alert:"알림만", confirm:"확인 후 진입", live:"자동 주문" }[C.mode]) + " · " + ["bnf", "pat"].filter(s => C.on[s]).map(s => NM[s] + " " + lev(s) + "배").join(" + ") + " · " + (C.demo ? "모의투자" : "실거래"));
  setInterval(() => tick(false), 30e3);
  setInterval(() => xTick(), 30e3); setTimeout(() => xTick(), 5000);
  setInterval(() => gTick(), 5000);
  setInterval(() => lwFast(), 5000);
  const bye = () => { out("봇 멈춤"); absStop(); try { saveSt(); lnSave(); } catch (e) {} process.exit(0); }; process.on("SIGTERM", bye); process.on("SIGINT", bye); }
function markOldIfFirst() { if (Date.now() - S.since < 120e3) markOld(); }
async function cli() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "run") return run();
  if (cmd === "setup" || cmd === "tg") return setup(cmd === "tg" ? "tg" : null);
  if (cmd === "websetup") { await websetup(); process.exit(0); }
  if (cmd === "status") { await syncTime(); console.log(EN ? await statusEn() : await statusText()); return; }
  if (cmd === "mode" && ["off", "alert", "confirm", "live"].includes(a)) { C.mode = a; saveCfg(); console.log(T("모드: " + a + " (실행 중인 봇이 30초 안에 반영해요)", "Mode: " + a + " (the running bot applies it within 30 s)")); return; }
  if (cmd === "lev" && NM[a] && +b >= 1) { C.lev[a] = Math.round(+b); saveCfg(); console.log(T(NM[a] + " 배율: " + lev(a) + "배", a + " leverage: " + lev(a) + "x")); return; }
  if (cmd === "on" && NM[a]) { C.on[a] = /^(y|1|on|켜)/.test(b || "y"); saveCfg(); console.log(T(NM[a] + ": " + (C.on[a] ? "켜짐" : "꺼짐"), a + ": " + (C.on[a] ? "on" : "off"))); return; }
  if (cmd === "version") { console.log("dantabot " + VERSION); return; }
  console.log(T("사용법: ", "Usage: ") + "dantabot status | mode off|alert|confirm|live | lev bnf|pat N | on bnf|pat y|n | setup | web | tg | log | watch | update | restart"); }
if (require.main === module) cli().catch(e => { console.error("오류:", e.message); process.exit(1); });
module.exports = { g3Enter, g3Watch, g3Split, g3Fast, SPDEF, spCheck, spMerge, g3On, aOrph, aOthers, aL, aRem, closeWatchA:closeWatch, aSig, aHandle, aEnter, aWatch, aLoop, aFast, aAdx, AX, abxStat, abxLine, abxClean, LN, lnApi, lnCheck, lnFast, lnPoll, lnList, lnBoot, lnClean, lnAt, absStart, absStop, absText, ABSR, tgCmd, gHold, GSEE, GTRY, lwStarLoad, lwCalc, lwStat, lwSigTxt, lwTick, lwFast, lwEnter, lwClose, lwLoad, lwWatch, lwRun, LWC, load4, guardRes, guardCheck, guardTrip, guardReset, guardResumeTick, guardResumeCancel, closeWatch, GWS, gWsSync, gCheck, gCf, gpCheck, xTick, xSigOf, xLoad, XB, XP, userP, DLYDEF, XODEF, winOf, sName, flipOpp, ask, decide, pendExpire, rviA, cciA, adxA, oscOf, sigStrength, rviAlert, OSC, startApi, approve, apiStatus, PAIR, gTick, gEnter, gWatch, gBars, GC, GARM, GTR, gTrig, gSL, mergeGp, gFilter, gRvi, gRviWarm, GRV, GRVI, get C() { return C; }, set C(v) { C = v; }, get S() { return S; }, W, enter, watch, tick, sigBnf, sigPat, loadBars, statusText, saveCfg, G };
