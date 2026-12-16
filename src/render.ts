import type { CheckReport } from "./adapter.js";
import type { ReportDiff } from "./diff.js";
import type { ParityReport } from "./parity.js";
import type { VerifyWorkerReport } from "./verify-worker.js";

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function countBreaksHunted(report: CheckReport): number {
  if (!report.hunt) return 0;
  let count = 0;
  if (report.hunt.fastest_win) count++;
  if (report.hunt.max_score) count++;
  if (report.hunt.cycle) count++;
  return count;
}

function replayTargetFlag(adapterPath: string): string {
  if (adapterPath.startsWith("cmd:")) {
    return `--cmd "${adapterPath.slice(4).trim()}"`;
  }
  return `--adapter ${adapterPath}`;
}

export function primaryReproCommand(report: CheckReport, outDir = ".metabreak"): string {
  const target = replayTargetFlag(report.adapter_path);
  const firstFailure = report.failures[0];
  if (firstFailure) {
    return `metabreak replay ${outDir}/${firstFailure.trace_file} ${target}`;
  }
  if (report.hunt?.cycle) {
    return `metabreak replay ${outDir}/${report.hunt.cycle.trace_file} ${target}`;
  }
  if (report.hunt?.fastest_win) {
    return `metabreak replay ${outDir}/${report.hunt.fastest_win.trace_file} ${target}`;
  }
  if (report.hunt?.max_score) {
    return `metabreak replay ${outDir}/${report.hunt.max_score.trace_file} ${target}`;
  }
  return `metabreak check ${report.adapter_path}`;
}

export function renderBalanceCardSvg(report: CheckReport, outDir = ".metabreak"): string {
  const breaks = countBreaksHunted(report);
  const hasAlert = report.summary.failure_count > 0 || Boolean(report.hunt?.cycle);
  const statusColor = hasAlert ? "#e06c58" : "#b8cc52";
  const statusLabel = hasAlert ? "BREAKS FOUND" : "CLEAN CHECK";
  const repro = primaryReproCommand(report, outDir);

  const highlightLines: string[] = [];
  if (report.failures[0]) {
    const f = report.failures[0];
    highlightLines.push(
      `FAILURE [${f.kind}] seed=${f.seed} shrunk ${f.original_steps}→${f.shrunk_steps} steps (${report.summary.failure_count} total)`
    );
  }
  if (report.hunt?.cycle) {
    const c = report.hunt.cycle;
    highlightLines.push(
      `CYCLE [loop] step ${c.cycle_start_step}→${c.cycle_end_step} (seed=${c.seed})`
    );
  }
  if (report.hunt?.fastest_win) {
    const w = report.hunt.fastest_win;
    highlightLines.push(
      `FASTEST WIN [${w.mode ?? "solo"}] ${w.steps} steps, score=${w.score ?? 0} (seed=${w.seed})`
    );
  }
  if (report.hunt?.max_score && highlightLines.length < 3) {
    const m = report.hunt.max_score;
    highlightLines.push(
      `MAX SCORE [${m.mode ?? "solo"}] ${m.score ?? 0} in ${m.steps} steps (seed=${m.seed})`
    );
  }
  if (highlightLines.length === 0) {
    highlightLines.push(
      `Determinism: ${report.determinism.passed ? "PASS" : "FAIL"} (${report.determinism.checked_games} games) · ${report.summary.steps_per_sec.toLocaleString("en-US")} steps/s`
    );
  }

  const linesSvg = highlightLines
    .slice(0, 3)
    .map(
      (line, idx) =>
        `<text x="36" y="${238 + idx * 22}" fill="#dce2d8" font-family="'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13">${esc(
          line.slice(0, 88)
        )}</text>`
    )
    .join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="840" height="360" viewBox="0 0 840 360" role="img" aria-label="Metabreak Balance Card for ${esc(
    report.game
  )}">
  <rect width="840" height="360" fill="#0c0e0c"/>
  <rect x="1" y="1" width="838" height="358" fill="none" stroke="#343832" stroke-width="1"/>

  <text x="36" y="42" fill="#8b9487" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="12" letter-spacing="1.5">METABREAK · CHECK + HUNT RECEIPT</text>
  <rect x="656" y="24" width="148" height="24" fill="#151715" stroke="${statusColor}" stroke-width="1"/>
  <text x="730" y="40" text-anchor="middle" fill="${statusColor}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" font-weight="600">${statusLabel}</text>

  <text x="36" y="80" fill="#dce2d8" font-family="'Instrument Sans', system-ui, -apple-system, sans-serif" font-size="26" font-weight="600">${esc(
    report.game
  )}</text>
  <text x="36" y="102" fill="#8b9487" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="12">${report.players}P sequential · ${esc(
    report.telemetry_disclaimer
  )}</text>

  <line x1="36" y1="120" x2="804" y2="120" stroke="#343832" stroke-width="1"/>

  <rect x="36" y="136" width="244" height="74" fill="#151715" stroke="#343832" stroke-width="1"/>
  <text x="52" y="158" fill="#8b9487" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11">GAMES</text>
  <text x="52" y="194" fill="#dce2d8" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="28" font-weight="600">${report.summary.games_completed}</text>

  <rect x="298" y="136" width="244" height="74" fill="#151715" stroke="#343832" stroke-width="1"/>
  <text x="314" y="158" fill="#8b9487" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11">FAILURES</text>
  <text x="314" y="194" fill="${report.summary.failure_count > 0 ? "#e06c58" : "#b8cc52"}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="28" font-weight="600">${report.summary.failure_count}</text>

  <rect x="560" y="136" width="244" height="74" fill="#151715" stroke="#343832" stroke-width="1"/>
  <text x="576" y="158" fill="#8b9487" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11">BREAKS HUNTED</text>
  <text x="576" y="194" fill="${breaks > 0 ? "#b8cc52" : "#dce2d8"}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="28" font-weight="600">${breaks}</text>

  ${linesSvg}

  <rect x="36" y="302" width="768" height="34" fill="#151715" stroke="#343832" stroke-width="1"/>
  <text x="50" y="323" fill="#b8cc52" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="12">$ ${esc(
    repro.slice(0, 88)
  )}</text>
</svg>
`;
}

export function renderBalanceCardHtml(report: CheckReport, outDir = ".metabreak"): string {
  const breaks = countBreaksHunted(report);
  const hasAlert = report.summary.failure_count > 0 || Boolean(report.hunt?.cycle);
  const repro = primaryReproCommand(report, outDir);

  const target = replayTargetFlag(report.adapter_path);

  const failuresHtml =
    report.failures.length === 0
      ? `<div class="empty">Zero invariant or determinism failures detected in ${report.summary.games_completed} seeded games.</div>`
      : report.failures
          .map(
            (f) => `
          <div class="row">
            <span class="tag alert">${esc(f.kind)}</span>
            <span class="mono">seed=${f.seed} · shrunk ${f.original_steps}→${f.shrunk_steps} steps</span>
            <div class="msg">${esc(f.message)}</div>
            <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(f.trace_file)} ${esc(target)}</code>
          </div>`
          )
          .join("");

  const huntItems: string[] = [];
  if (report.hunt?.cycle) {
    const c = report.hunt.cycle;
    huntItems.push(`
      <div class="row">
        <span class="tag alert">cycle</span>
        <span class="mono">step ${c.cycle_start_step} → ${c.cycle_end_step} · seed=${c.seed}</span>
        <div class="msg">${esc(c.message)}</div>
        <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(c.trace_file)} ${esc(target)}</code>
      </div>`);
  }
  if (report.hunt?.fastest_win) {
    const w = report.hunt.fastest_win;
    huntItems.push(`
      <div class="row">
        <span class="tag signal">fastest_win (${esc(w.mode ?? "solo")})</span>
        <span class="mono">${w.steps} steps · score=${w.score ?? 0} · seed=${w.seed}</span>
        <div class="msg">${esc(w.message)}</div>
        <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(w.trace_file)} ${esc(target)}</code>
      </div>`);
  }
  if (report.hunt?.max_score) {
    const m = report.hunt.max_score;
    huntItems.push(`
      <div class="row">
        <span class="tag signal">max_score (${esc(m.mode ?? "solo")})</span>
        <span class="mono">score=${m.score ?? 0} · ${m.steps} steps · seed=${m.seed}</span>
        <div class="msg">${esc(m.message)}</div>
        <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(m.trace_file)} ${esc(target)}</code>
      </div>`);
  }

  const seatRows = report.seat_telemetry
    .map(
      (s) => `
      <tr>
        <td class="mono">Seat ${s.seat}</td>
        <td class="mono">${(s.win_rate * 100).toFixed(1)}%</td>
        <td class="mono">[${(s.ci_95[0] * 100).toFixed(1)}%, ${(s.ci_95[1] * 100).toFixed(1)}%]</td>
        <td class="mono">${s.wins}W / ${s.ties}T / ${s.losses}L</td>
        <td class="mono">${s.insufficient_evidence ? "insufficient_evidence" : "powered"}</td>
      </tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Metabreak Card — ${esc(report.game)}</title>
  <style>
    :root {
      --bg: #0c0e0c;
      --well: #151715;
      --line: #343832;
      --ink: #dce2d8;
      --muted: #8b9487;
      --signal: #b8cc52;
      --alert: #e06c58;
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 20px; background: #000000; color: var(--ink); font-family: "Instrument Sans", system-ui, -apple-system, sans-serif; }
    .card { max-width: 860px; margin: 0 auto; background: var(--bg); border: 1px solid var(--line); padding: 28px; }
    .top { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; border-bottom: 1px solid var(--line); padding-bottom: 16px; }
    .kicker { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; letter-spacing: 0.12em; color: var(--muted); }
    h1 { margin: 6px 0 4px; font-size: 26px; font-weight: 600; }
    .badge { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; padding: 4px 10px; border: 1px solid ${hasAlert ? "var(--alert)" : "var(--signal)"}; color: ${hasAlert ? "var(--alert)" : "var(--signal)"}; background: var(--well); }
    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 20px 0; }
    .stat { background: var(--well); border: 1px solid var(--line); padding: 14px 16px; }
    .stat-label { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; color: var(--muted); }
    .stat-val { font-family: "IBM Plex Mono", ui-monospace, monospace; font-variant-numeric: tabular-nums; font-size: 28px; font-weight: 600; margin-top: 6px; }
    .stat-val.alert { color: var(--alert); }
    .stat-val.signal { color: var(--signal); }
    .repro-bar { background: var(--well); border: 1px solid var(--line); padding: 12px 14px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 13px; color: var(--signal); overflow-x: auto; margin-bottom: 22px; }
    h2 { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); margin: 22px 0 10px; }
    .row { background: var(--well); border: 1px solid var(--line); padding: 12px 14px; margin-bottom: 10px; }
    .tag { display: inline-block; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; padding: 2px 6px; margin-right: 8px; border: 1px solid var(--line); }
    .tag.alert { color: var(--alert); border-color: var(--alert); }
    .tag.signal { color: var(--signal); border-color: var(--signal); }
    .mono { font-family: "IBM Plex Mono", ui-monospace, monospace; font-variant-numeric: tabular-nums; font-size: 12px; color: var(--muted); }
    .msg { margin: 8px 0 6px; font-size: 14px; }
    .cmd { display: block; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; color: var(--signal); }
    table { width: 100%; border-collapse: collapse; background: var(--well); border: 1px solid var(--line); }
    th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--line); font-size: 12px; }
    th { font-family: "IBM Plex Mono", ui-monospace, monospace; color: var(--muted); font-weight: 500; }
    .empty { background: var(--well); border: 1px solid var(--line); padding: 12px 14px; color: var(--muted); font-size: 13px; }
    .footer { margin-top: 24px; padding-top: 14px; border-top: 1px solid var(--line); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; color: var(--muted); }
    .footer a { color: var(--ink); text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card">
    <div class="top">
      <div>
        <div class="kicker">METABREAK · CHECK + HUNT RECEIPT</div>
        <h1>${esc(report.game)}</h1>
        <div class="mono">${report.players}P sequential · ${report.summary.steps_per_sec.toLocaleString("en-US")} steps/s · determinism ${
    report.determinism.passed ? "PASS" : "FAIL"
  } (${report.determinism.checked_games} games)</div>
      </div>
      <div class="badge">${hasAlert ? "BREAKS FOUND" : "CLEAN CHECK"}</div>
    </div>

    <section class="stats">
      <div class="stat">
        <div class="stat-label">GAMES</div>
        <div class="stat-val">${report.summary.games_completed}</div>
      </div>
      <div class="stat">
        <div class="stat-label">FAILURES</div>
        <div class="stat-val ${report.summary.failure_count > 0 ? "alert" : "signal"}">${report.summary.failure_count}</div>
      </div>
      <div class="stat">
        <div class="stat-label">BREAKS HUNTED</div>
        <div class="stat-val ${breaks > 0 ? "signal" : ""}">${breaks}</div>
      </div>
    </section>

    <div class="repro-bar">$ ${esc(repro)}</div>

    <h2>Invariant &amp; Determinism Failures (${report.summary.failure_count} total, ${report.summary.stored_failures} stored witnesses)</h2>
    ${failuresHtml}

    <h2>Existence Proofs Hunted</h2>
    ${
      huntItems.length > 0
        ? huntItems.join("")
        : `<div class="empty">Run <code>metabreak hunt ${esc(report.adapter_path)}</code> to hunt fastest-win, max-score, and infinite-cycle traces.</div>`
    }

    <h2>Seat Telemetry (${esc(report.telemetry_disclaimer)})</h2>
    <table>
      <thead>
        <tr><th>Seat</th><th>Win Rate</th><th>95% Wilson CI</th><th>W / T / L</th><th>Power</th></tr>
      </thead>
      <tbody>${seatRows}</tbody>
    </table>

    <footer class="footer">
      <span>Generated ${esc(report.generated_at)} · schema ${esc(report.schema_version)}</span>
      <span>Need a shippable &lt;500 KB offline AI bot? <a href="https://metabreak.dev/studios#bot-waitlist">Join the waitlist</a> · Built by Makotec</span>
    </footer>
  </main>
</body>
</html>
`;
}

export function renderTerminalSummary(report: CheckReport, outDir: string): string {
  const breaks = countBreaksHunted(report);
  const target = replayTargetFlag(report.adapter_path);
  const lines: string[] = [];
  lines.push(`METABREAK · ${report.game} (${report.players}P sequential)`);
  lines.push(
    `  games: ${report.summary.games_completed}  |  failures: ${report.summary.failure_count} (${report.summary.stored_failures} witnesses)  |  breaks hunted: ${breaks}  |  ${report.summary.steps_per_sec.toLocaleString(
      "en-US"
    )} steps/s`
  );
  lines.push(
    `  determinism: ${report.determinism.passed ? "PASS" : "FAIL"} (${report.determinism.checked_games} checked, ${report.determinism.mismatches} mismatches)  |  stalls: ${report.summary.stall_count} (${(
      report.summary.stall_rate * 100
    ).toFixed(1)}%)`
  );

  if (report.failures.length > 0) {
    lines.push("  failures:");
    for (const f of report.failures) {
      lines.push(
        `    - [${f.kind}] seed=${f.seed} shrunk ${f.original_steps}→${f.shrunk_steps} steps: ${f.message}`
      );
      lines.push(`      repro: metabreak replay ${outDir}/${f.trace_file} ${target}`);
    }
  }

  if (report.hunt) {
    lines.push(
      `  hunt (${report.hunt.episodes_evaluated} episodes across ${report.hunt.generations} gens in ${report.hunt.elapsed_ms} ms):`
    );
    if (report.hunt.cycle) {
      const c = report.hunt.cycle;
      lines.push(`    - [cycle] ${c.message}`);
      lines.push(`      repro: metabreak replay ${outDir}/${c.trace_file} ${target}`);
    }
    if (report.hunt.fastest_win) {
      const w = report.hunt.fastest_win;
      lines.push(`    - [fastest_win:${w.mode ?? "solo"}] ${w.message}`);
      lines.push(`      repro: metabreak replay ${outDir}/${w.trace_file} ${target}`);
    }
    if (report.hunt.max_score) {
      const m = report.hunt.max_score;
      lines.push(`    - [max_score:${m.mode ?? "solo"}] ${m.message}`);
      lines.push(`      repro: metabreak replay ${outDir}/${m.trace_file} ${target}`);
    }
  }

  lines.push(`  seat telemetry (${report.telemetry_disclaimer}):`);
  for (const s of report.seat_telemetry) {
    const flag = s.insufficient_evidence ? " [insufficient_evidence]" : "";
    lines.push(
      `    - Seat ${s.seat}: ${(s.win_rate * 100).toFixed(1)}% 95% Wilson CI [${(
        s.ci_95[0] * 100
      ).toFixed(1)}%, ${(s.ci_95[1] * 100).toFixed(1)}%] (${s.wins}W/${s.ties}T/${s.losses}L, n=${s.decided_games})${flag}`
    );
  }

  lines.push(
    `  artifacts: ${outDir}/check-report.v1.json, ${outDir}/balance-card.html, ${outDir}/balance-card.svg`
  );
  return lines.join("\n");
}

export function renderDiffSummary(diff: ReportDiff): string {
  const lines: string[] = [];
  lines.push(
    `METABREAK DIFF · ${diff.game_base} → ${diff.game_head}  [verdict: ${diff.verdict.toUpperCase()}]`
  );
  lines.push(
    `  failures delta: ${diff.failure_count_delta >= 0 ? "+" : ""}${diff.failure_count_delta}  |  stalls delta: ${
      diff.stall_count_delta >= 0 ? "+" : ""
    }${diff.stall_count_delta} (${(diff.stall_rate_delta * 100).toFixed(1)} pp)  |  determinism: ${
      diff.determinism_changed
    }`
  );
  if (diff.new_failure_kinds.length > 0) {
    lines.push(`  new failure kinds: ${diff.new_failure_kinds.join(", ")}`);
  }
  if (diff.fixed_failure_kinds.length > 0) {
    lines.push(`  fixed failure kinds: ${diff.fixed_failure_kinds.join(", ")}`);
  }
  lines.push(
    `  hunt deltas: fastest_win=${diff.hunt_deltas.fastest_win_steps_delta ?? "n/a"} steps  |  max_score=${
      diff.hunt_deltas.max_score_delta ?? "n/a"
    }  |  cycle=${diff.hunt_deltas.cycle_status}`
  );
  return lines.join("\n");
}

export function renderParitySummary(report: ParityReport): string {
  const lines: string[] = [];
  lines.push(
    `METABREAK PARITY · ${report.authoritative_game} vs ${report.accelerator_game}  [${
      report.passed ? "PASS" : "DIVERGED"
    }]`
  );
  lines.push(
    `  games: ${report.games_checked}  |  steps: ${report.total_steps_checked}  |  randomness: ${report.randomness_auth}  |  elapsed: ${report.elapsed_ms} ms`
  );
  for (const d of report.divergences) {
    lines.push(
      `  - [${d.category}] seed=${d.seed} step=${d.divergence_step} (shrunk ${d.original_steps}→${d.shrunk_steps} steps): ${d.message}`
    );
  }
  return lines.join("\n");
}

export function renderVerifyWorkerSummary(report: VerifyWorkerReport): string {
  const lines: string[] = [];
  lines.push(
    `METABREAK VERIFY-WORKER (${report.mode})  [${report.passed ? "PASS" : "FAIL"}]`
  );
  if (report.protocol_checks.length > 0) {
    lines.push("  protocol mode:");
    for (const c of report.protocol_checks) {
      lines.push(`    - [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.detail}`);
    }
  }
  if (report.fixture_checks.length > 0) {
    lines.push("  fixture mode:");
    for (const c of report.fixture_checks) {
      lines.push(`    - [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.detail}`);
    }
  }
  return lines.join("\n");
}
