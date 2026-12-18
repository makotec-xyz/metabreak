import type { CheckReport, ExactDecision } from "./adapter.js";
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

function truncateEllipsis(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)) + "…";
}

function formatActionChain(decisions: readonly ExactDecision[], maxShown = 6): string {
  if (decisions.length === 0) return "(0 steps)";
  const keys = decisions.slice(0, maxShown).map((d) => d.key);
  const suffix = decisions.length > maxShown ? ` → … (+${decisions.length - maxShown})` : "";
  return keys.join(" → ") + suffix;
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
  if (report.adapter_path === "builtin:demo") {
    return "npx github:makotec-xyz/metabreak demo";
  }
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

interface HeadlineVerdict {
  hasAlert: boolean;
  badge: string;
  accentColor: string;
  headline: string;
  chain: string;
  serial: string;
}

function deriveHeadlineVerdict(report: CheckReport): HeadlineVerdict {
  const breaks = countBreaksHunted(report);
  const hasAlert = report.summary.failure_count > 0 || breaks > 0;

  if (report.hunt?.cycle) {
    const c = report.hunt.cycle;
    const loopLen = (c.cycle_end_step ?? c.steps) - (c.cycle_start_step ?? 0);
    return {
      hasAlert: true,
      badge: "BREAKS FOUND",
      accentColor: "#f26457",
      headline: `Infinite cycle in ${loopLen} step${loopLen === 1 ? "" : "s"}`,
      chain: formatActionChain(c.decisions),
      serial: `SEED #${c.seed} · LOOP STEP ${c.cycle_start_step ?? 0} → ${c.cycle_end_step ?? c.steps}`,
    };
  }
  if (report.failures[0]) {
    const f = report.failures[0];
    return {
      hasAlert: true,
      badge: "BREAKS FOUND",
      accentColor: "#f26457",
      headline: `${f.kind.replaceAll("_", " ")} in ${f.shrunk_steps} step${f.shrunk_steps === 1 ? "" : "s"}`,
      chain: formatActionChain(f.decisions),
      serial: `SEED #${f.seed} · SHRUNK ${f.original_steps} → ${f.shrunk_steps} STEPS · ${report.summary.failure_count} TOTAL`,
    };
  }
  if (report.hunt?.fastest_win) {
    const w = report.hunt.fastest_win;
    return {
      hasAlert: true,
      badge: "BREAKS HUNTED",
      accentColor: "#f0b44c",
      headline: `Win in ${w.steps} step${w.steps === 1 ? "" : "s"} (${w.mode ?? "solo"})`,
      chain: formatActionChain(w.decisions),
      serial: `SEED #${w.seed} · SCORE ${w.score ?? 0}`,
    };
  }
  if (report.hunt?.max_score) {
    const m = report.hunt.max_score;
    return {
      hasAlert: true,
      badge: "BREAKS HUNTED",
      accentColor: "#f0b44c",
      headline: `Max score ${m.score ?? 0} in ${m.steps} steps`,
      chain: formatActionChain(m.decisions),
      serial: `SEED #${m.seed} · MODE ${(m.mode ?? "solo").toUpperCase()}`,
    };
  }
  return {
    hasAlert,
    badge: "CLEAN CHECK",
    accentColor: "#3cd495",
    headline: `CLEAN · ${report.summary.games_completed} games · ${
      report.determinism.passed ? "deterministic" : "non-deterministic"
    }`,
    chain: `${report.summary.steps_per_sec.toLocaleString("en-US")} steps/s · 0 invariant failures · ${
      report.summary.stall_count
    } stalls`,
    serial: `DETERMINISM ${report.determinism.passed ? "PASS" : "FAIL"} (${report.determinism.checked_games} CHECKED)`,
  };
}

/**
 * Renders a 1200x630 Tactical Strategy Studio (Direction B) social-ready SVG Receipt.
 * Palette: #0b0e13 obsidian, #12161e slate, #242e40 hairlines, #f0b44c amber, #3cd495 emerald, #f26457 coral.
 */
export function renderBalanceCardSvg(report: CheckReport, outDir = ".metabreak"): string {
  const breaks = countBreaksHunted(report);
  const verdict = deriveHeadlineVerdict(report);
  const repro = truncateEllipsis(primaryReproCommand(report, outDir), 92);

  const secondaryItems: string[] = [];
  if (report.hunt?.fastest_win && report.hunt?.cycle) {
    const w = report.hunt.fastest_win;
    secondaryItems.push(
      `FASTEST WIN (${w.mode ?? "solo"}): ${w.steps} steps · ${formatActionChain(w.decisions, 4)} (seed #${w.seed})`
    );
  }
  if (report.failures[0] && report.hunt?.cycle) {
    const f = report.failures[0];
    secondaryItems.push(
      `CRASH [${f.kind}]: shrunk ${f.original_steps}→${f.shrunk_steps} steps · ${truncateEllipsis(f.message, 58)}`
    );
  }
  if (secondaryItems.length === 0) {
    secondaryItems.push(
      `Determinism: ${report.determinism.passed ? "PASS" : "FAIL"} (${report.determinism.checked_games} checked) · ${report.summary.steps_per_sec.toLocaleString("en-US")} steps/s`
    );
  }

  const secondarySvg = secondaryItems
    .slice(0, 2)
    .map(
      (line, idx) =>
        `<text x="56" y="${336 + idx * 28}" fill="#9aa7bc" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="15">${esc(
          truncateEllipsis(line, 102)
        )}</text>`
    )
    .join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="Metabreak Tactical Receipt for ${esc(
    report.game
  )}">
  <rect width="1200" height="630" fill="#0b0e13"/>
  <rect x="20" y="20" width="1160" height="590" fill="#12161e" stroke="#242e40" stroke-width="1.5"/>

  <!-- Top bar: Hex mark + Game + Status Badge -->
  <polygon points="68,54 80,61 80,75 68,82 56,75 56,61" fill="none" stroke="#f0b44c" stroke-width="2"/>
  <text x="96" y="73" fill="#e8edf5" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="16" font-weight="700" letter-spacing="1.6">METABREAK</text>
  <text x="228" y="73" fill="#8b97ab" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="14">· ${esc(
    truncateEllipsis(report.game, 54)
  )} (${report.players}P)</text>

  <rect x="954" y="50" width="190" height="32" fill="#0b0e13" stroke="${verdict.accentColor}" stroke-width="1.5"/>
  <text x="1049" y="71" text-anchor="middle" fill="${verdict.accentColor}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="13" font-weight="700" letter-spacing="1.2">${verdict.badge}</text>

  <line x1="56" y1="102" x2="1144" y2="102" stroke="#242e40" stroke-width="1"/>

  <!-- Dominant Verdict Headline + Action Chain -->
  <text x="56" y="138" fill="${verdict.accentColor}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="13" font-weight="600" letter-spacing="1.4">${esc(
    verdict.serial
  )}</text>
  <text x="56" y="206" fill="#e8edf5" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="52" font-weight="700">${esc(
    truncateEllipsis(verdict.headline, 38)
  )}</text>

  <rect x="56" y="232" width="1088" height="62" fill="#0b0e13" stroke="#242e40" stroke-width="1"/>
  <text x="76" y="270" fill="#f0b44c" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="20" font-weight="600">${esc(
    truncateEllipsis(verdict.chain, 84)
  )}</text>

  ${secondarySvg}

  <!-- Thin 3-Column Ledger Row -->
  <line x1="56" y1="398" x2="1144" y2="398" stroke="#242e40" stroke-width="1"/>

  <rect x="56" y="416" width="346" height="84" fill="#0b0e13" stroke="#242e40" stroke-width="1"/>
  <text x="76" y="444" fill="#8b97ab" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="12" letter-spacing="1.2">GAMES CHECKED</text>
  <text x="76" y="484" fill="#e8edf5" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="32" font-weight="700">${report.summary.games_completed}</text>

  <rect x="427" y="416" width="346" height="84" fill="#0b0e13" stroke="#242e40" stroke-width="1"/>
  <text x="447" y="444" fill="#8b97ab" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="12" letter-spacing="1.2">FAILURES</text>
  <text x="447" y="484" fill="${report.summary.failure_count > 0 ? "#f26457" : "#3cd495"}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="32" font-weight="700">${report.summary.failure_count}</text>

  <rect x="798" y="416" width="346" height="84" fill="#0b0e13" stroke="#242e40" stroke-width="1"/>
  <text x="818" y="444" fill="#8b97ab" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="12" letter-spacing="1.2">BREAKS HUNTED</text>
  <text x="818" y="484" fill="${breaks > 0 ? "#f26457" : "#3cd495"}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="32" font-weight="700">${breaks}</text>

  <!-- Repro Command + Footer -->
  <rect x="56" y="520" width="760" height="44" fill="#0b0e13" stroke="#242e40" stroke-width="1"/>
  <text x="74" y="547" fill="#3cd495" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="14">$ ${esc(
    repro
  )}</text>

  <text x="1144" y="547" text-anchor="end" fill="#8b97ab" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="13">metabreak.dev · npx github:makotec-xyz/metabreak demo</text>
</svg>
`;
}

export function renderBalanceCardHtml(report: CheckReport, outDir = ".metabreak"): string {
  const breaks = countBreaksHunted(report);
  const verdict = deriveHeadlineVerdict(report);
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
            <div class="chain">${esc(formatActionChain(f.decisions, 8))}</div>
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
        <div class="chain">${esc(formatActionChain(c.decisions, 8))}</div>
        <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(c.trace_file)} ${esc(target)}</code>
      </div>`);
  }
  if (report.hunt?.fastest_win) {
    const w = report.hunt.fastest_win;
    huntItems.push(`
      <div class="row">
        <span class="tag amber">fastest_win (${esc(w.mode ?? "solo")})</span>
        <span class="mono">${w.steps} steps · score=${w.score ?? 0} · seed=${w.seed}</span>
        <div class="msg">${esc(w.message)}</div>
        <div class="chain">${esc(formatActionChain(w.decisions, 8))}</div>
        <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(w.trace_file)} ${esc(target)}</code>
      </div>`);
  }
  if (report.hunt?.max_score) {
    const m = report.hunt.max_score;
    huntItems.push(`
      <div class="row">
        <span class="tag amber">max_score (${esc(m.mode ?? "solo")})</span>
        <span class="mono">score=${m.score ?? 0} · ${m.steps} steps · seed=${m.seed}</span>
        <div class="msg">${esc(m.message)}</div>
        <div class="chain">${esc(formatActionChain(m.decisions, 8))}</div>
        <code class="cmd">$ metabreak replay ${esc(outDir)}/${esc(m.trace_file)} ${esc(target)}</code>
      </div>`);
  }

  let telemetrySectionHtml: string;
  if (report.players === 1 && report.seat_telemetry[0]) {
    const s = report.seat_telemetry[0];
    telemetrySectionHtml = `
      <h2>Solo Telemetry (${esc(report.telemetry_disclaimer)})</h2>
      <div class="empty mono">Random-play win rate: ${(s.win_rate * 100).toFixed(1)}% · 95% Wilson CI [${(
        s.ci_95[0] * 100
      ).toFixed(1)}%, ${(s.ci_95[1] * 100).toFixed(1)}%] · ${s.wins}W / ${s.losses}L (n=${s.decided_games})</div>`;
  } else {
    const seatRows = report.seat_telemetry
      .map(
        (s) => `
      <tr>
        <td class="mono">Seat ${s.seat}</td>
        <td class="mono">${(s.win_rate * 100).toFixed(1)}%</td>
        <td class="mono">[${(s.ci_95[0] * 100).toFixed(1)}%, ${(s.ci_95[1] * 100).toFixed(1)}%]</td>
        <td class="mono">${s.wins}W / ${s.ties}T / ${s.losses}L</td>
        <td class="mono">${s.insufficient_evidence ? "low sample" : "powered"}</td>
      </tr>`
      )
      .join("");
    telemetrySectionHtml = `
      <h2>Seat Telemetry (${esc(report.telemetry_disclaimer)})</h2>
      <table>
        <thead>
          <tr><th>Seat</th><th>Win Rate</th><th>95% Wilson CI</th><th>W / T / L</th><th>Sample</th></tr>
        </thead>
        <tbody>${seatRows}</tbody>
      </table>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Metabreak Tactical Receipt — ${esc(report.game)}</title>
  <style>
    :root {
      --bg: #0b0e13;
      --well: #12161e;
      --panel: #171c26;
      --line: #242e40;
      --ink: #e8edf5;
      --muted: #8b97ab;
      --amber: #f0b44c;
      --emerald: #3cd495;
      --coral: #f26457;
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 20px; background: var(--bg); color: var(--ink); font-family: "Space Grotesk", system-ui, -apple-system, sans-serif; }
    .card { max-width: 920px; margin: 0 auto; background: var(--well); border: 1px solid var(--line); padding: 28px 32px; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 16px; border-bottom: 1px solid var(--line); padding-bottom: 16px; }
    .brand { display: flex; align-items: center; gap: 10px; }
    .kicker { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; letter-spacing: 0.12em; color: var(--muted); }
    .badge { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; font-weight: 700; letter-spacing: 0.1em; padding: 5px 12px; border: 1px solid ${verdict.accentColor}; color: ${verdict.accentColor}; background: var(--bg); }
    .serial { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; color: ${verdict.accentColor}; margin-top: 20px; letter-spacing: 0.08em; }
    h1 { margin: 8px 0 14px; font-size: 38px; line-height: 1.1; font-weight: 700; }
    .hero-chain { background: var(--bg); border: 1px solid var(--line); padding: 14px 16px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 16px; font-weight: 600; color: var(--amber); overflow-x: auto; }
    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 20px 0; }
    .stat { background: var(--bg); border: 1px solid var(--line); padding: 14px 16px; }
    .stat-label { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; letter-spacing: 0.08em; color: var(--muted); }
    .stat-val { font-family: "IBM Plex Mono", ui-monospace, monospace; font-variant-numeric: tabular-nums; font-size: 28px; font-weight: 700; margin-top: 6px; }
    .stat-val.alert { color: var(--coral); }
    .stat-val.pass { color: var(--emerald); }
    .repro-bar { background: var(--bg); border: 1px solid var(--line); padding: 12px 14px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 13px; color: var(--emerald); overflow-x: auto; margin-bottom: 22px; }
    h2 { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); margin: 22px 0 10px; }
    .row { background: var(--bg); border: 1px solid var(--line); padding: 12px 14px; margin-bottom: 10px; }
    .tag { display: inline-block; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; padding: 2px 7px; margin-right: 8px; border: 1px solid var(--line); }
    .tag.alert { color: var(--coral); border-color: var(--coral); }
    .tag.amber { color: var(--amber); border-color: var(--amber); }
    .mono { font-family: "IBM Plex Mono", ui-monospace, monospace; font-variant-numeric: tabular-nums; font-size: 12px; color: var(--muted); }
    .msg { margin: 8px 0 4px; font-size: 14px; }
    .chain { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; color: var(--amber); margin-bottom: 6px; }
    .cmd { display: block; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; color: var(--emerald); }
    table { width: 100%; border-collapse: collapse; background: var(--bg); border: 1px solid var(--line); }
    th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--line); font-size: 12px; }
    th { font-family: "IBM Plex Mono", ui-monospace, monospace; color: var(--muted); font-weight: 500; }
    .empty { background: var(--bg); border: 1px solid var(--line); padding: 12px 14px; color: var(--muted); font-size: 13px; }
    .footer { margin-top: 24px; padding-top: 14px; border-top: 1px solid var(--line); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 11px; color: var(--muted); }
    .footer a { color: var(--ink); text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card">
    <div class="top">
      <div class="brand">
        <svg width="24" height="24" viewBox="0 0 28 28" aria-hidden="true"><polygon points="14,2 25,8 25,20 14,26 3,20 3,8" fill="none" stroke="#f0b44c" stroke-width="2"/></svg>
        <div class="kicker">METABREAK · ${esc(report.game)} (${report.players}P)</div>
      </div>
      <div class="badge">${verdict.badge}</div>
    </div>

    <div class="serial">${esc(verdict.serial)}</div>
    <h1>${esc(verdict.headline)}</h1>
    <div class="hero-chain">${esc(verdict.chain)}</div>

    <section class="stats">
      <div class="stat">
        <div class="stat-label">GAMES CHECKED</div>
        <div class="stat-val">${report.summary.games_completed}</div>
      </div>
      <div class="stat">
        <div class="stat-label">FAILURES</div>
        <div class="stat-val ${report.summary.failure_count > 0 ? "alert" : "pass"}">${report.summary.failure_count}</div>
      </div>
      <div class="stat">
        <div class="stat-label">BREAKS HUNTED</div>
        <div class="stat-val ${breaks > 0 ? "alert" : "pass"}">${breaks}</div>
      </div>
    </section>

    <div class="repro-bar">$ ${esc(repro)}</div>

    <h2>Invariant &amp; Determinism Failures (${report.summary.failure_count} total, ${report.summary.stored_failures} witnesses)</h2>
    ${failuresHtml}

    <h2>Existence Proofs Hunted</h2>
    ${
      huntItems.length > 0
        ? huntItems.join("")
        : `<div class="empty">Run <code>npx github:makotec-xyz/metabreak demo</code> or <code>metabreak hunt ${esc(report.adapter_path)}</code> to hunt fastest-win, max-score, and infinite-cycle traces.</div>`
    }

    ${telemetrySectionHtml}

    <footer class="footer">
      <span>metabreak.dev · npx github:makotec-xyz/metabreak demo · schema ${esc(report.schema_version)}</span>
      <span>Need a shippable &lt;500 KiB offline AI bot? <a href="https://metabreak.dev/studios#waitlist">Join the waitlist</a> · Built by Makotec</span>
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
      lines.push(`      chain: ${formatActionChain(c.decisions, 6)}`);
      lines.push(`      repro: metabreak replay ${outDir}/${c.trace_file} ${target}`);
    }
    if (report.hunt.fastest_win) {
      const w = report.hunt.fastest_win;
      lines.push(`    - [fastest_win:${w.mode ?? "solo"}] ${w.message}`);
      lines.push(`      chain: ${formatActionChain(w.decisions, 6)}`);
      lines.push(`      repro: metabreak replay ${outDir}/${w.trace_file} ${target}`);
    }
    if (report.hunt.max_score) {
      const m = report.hunt.max_score;
      lines.push(`    - [max_score:${m.mode ?? "solo"}] ${m.message}`);
      lines.push(`      repro: metabreak replay ${outDir}/${m.trace_file} ${target}`);
    }
    if (report.hunt.action_coverage?.never_offered_from_catalog === null) {
      lines.push(
        "    hint: implement actionCatalog() on your adapter to detect unreachable/dead actions."
      );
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
