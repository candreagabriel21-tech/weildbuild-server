// WeildBuild Laptop Bridge, status page (http://localhost:7878).
// One self-contained HTML page: green/red dots for the things that matter, the recent
// log lines, the backup list and a "Back up now" button. No external assets.

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function dot(ok, label, detail) {
  return `<div class="row"><span class="dot ${ok ? "ok" : "bad"}"></span><div><b>${esc(label)}</b><div class="muted">${esc(detail)}</div></div></div>`;
}

export function statusPageHtml(s) {
  const rows = [
    dot(true, "Local database", "Postgres is running on this computer"),
    dot(s.serverReachable, "Server connection", s.serverReachable ? `last contact ${s.lastPollSecondsAgo} s ago` : `not reachable${s.lastError ? `: ${s.lastError}` : ""}`),
    dot(s.jobsFailed === 0, "Jobs", `${s.jobsOk} done, ${s.jobsFailed} failed`),
  ];
  const errors = (s.recentErrors || []).map((e) => `<li>${esc(e)}</li>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>WeildBuild Bridge</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font:13px Arial,Helvetica,sans-serif;background:#f0f0f0;color:#1a1a1a;margin:0;padding:24px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:18px 0 6px}
.card{background:#fff;border:2px solid #9a9a9a;box-shadow:1px 1px 1px rgba(0,0,0,.3);padding:12px 14px;max-width:640px}
.row{display:flex;gap:10px;align-items:flex-start;margin:6px 0}
.dot{width:12px;height:12px;border:1px solid #555;margin-top:3px;flex:none}
.ok{background:#28a745}.bad{background:#dc3545}
.muted{color:#666;font-size:12px}
button{font:13px Arial;background:#4a86e8;color:#fff;border:1px solid #3b6fc9;padding:6px 12px;cursor:pointer}
ul{margin:4px 0;padding-left:18px;max-height:140px;overflow:auto}
code{font:12px "Courier New",monospace}
</style></head><body>
<div class="card">
<h1>WeildBuild Bridge <span class="muted">v${esc(s.version)}</span></h1>
<div class="muted">This computer stores the platform's database and files. Keep it on while people play.</div>
<h2>Status</h2>
${rows.join("")}
<div class="muted">Uptime ${Math.floor(s.uptimeSeconds / 3600)} h ${Math.floor((s.uptimeSeconds % 3600) / 60)} min &middot; server <code>${esc(s.renderUrl)}</code></div>
<h2>Backups</h2>
<div class="muted">Daily at ${esc(s.backupHour)} (local time), kept: ${esc((s.backups || []).length)} listed. Files: <code>${esc(s.storageDir)}</code></div>
<ul>${(s.backups || []).map((b) => `<li>${esc(b.key)} &middot; ${(b.bytes / 1024).toFixed(0)} KB</li>`).join("") || "<li class='muted'>none yet</li>"}</ul>
<button onclick="backupNow(this)">Back up now</button> <span id="backupResult" class="muted"></span>
<h2>Updates</h2>
<div class="muted">Self-update from GitHub: ${esc(s.updateCheck)}</div>
${errors ? `<h2>Recent problems</h2><ul>${errors}</ul>` : ""}
</div>
<script>
function backupNow(btn){btn.disabled=true;btn.textContent="Working…";fetch("/backup",{method:"POST"}).then(r=>r.json()).then(r=>{document.getElementById("backupResult").textContent=r.ok?("Done: "+r.file+" ("+Object.values(r.counts).reduce((a,b)=>a+b,0)+" rows)"):("Failed: "+r.error);btn.disabled=false;btn.textContent="Back up now";if(r.ok)setTimeout(()=>location.reload(),1500)}).catch(e=>{document.getElementById("backupResult").textContent="Failed: "+e;btn.disabled=false;btn.textContent="Back up now"})}
</script></body></html>`;
}
