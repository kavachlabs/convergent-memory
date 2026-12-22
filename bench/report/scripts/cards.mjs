// Run after building the report with Node and librsvg's rsvg-convert installed.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const file = path => new URL("../" + path, import.meta.url);
const { models, taskCount, totalRuns } = JSON.parse(readFileSync(file("dist/data.json"))).experiment;
const scores = id => models.find(m => m.id === id).subsets.all250;
const old = scores("claude-sonnet-5-5").control;
const { control, treatment } = scores("claude-sonnet-5-6");
const glm = scores("glm-5.3-flash");
const upgrade = control.passed - old.passed;
const memory = treatment.passed - control.passed;
const logo = readFileSync(file("src/kavachlabs-banner-dark.svg"), "utf8")
  .replace('width="481" height="120"', 'x="41" y="22" width="190" height="48"');
const mint = "#48efd1", white = "#f5f6f4", gray = "#b5c3cf";
function text(x,y,size,label,color=white,font="Arial",weight=400,anchor="start") {
  return `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" fill="${color}">${label}</text>`;
}
function bar(x,y,width,highlight) {
  return `<rect x="${x}" y="${y}" width="${width}" height="28" fill="${highlight ? 'url(#stripes)' : gray}"/>`;
}
function render(path, body) {
  const input = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <defs>
    <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="#192629"/></pattern>
    <pattern id="stripes" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(30)"><rect width="7" height="7" fill="${mint}"/><path d="M0 0V7" stroke="#119987" stroke-width="2"/></pattern>
    <radialGradient id="glow"><stop stop-color="#0a3936"/><stop offset="1" stop-color="#090e12"/></radialGradient>
  </defs>
  <rect width="1200" height="630" fill="#090e12"/><circle cx="240" cy="365" r="440" fill="url(#glow)"/>
  <rect width="1200" height="630" fill="url(#grid)"/>${logo}
  ${text(1148,56,23,"Convergent Memory Bench",white,"Arial",700,"end")}
  <path d="M52 87H1148M52 548H1148" stroke="#405257"/>
  ${body}
  ${text(52,598,25,taskCount+" blind API-drift tasks     /     "+models.length+" models     /     "+totalRuns.toLocaleString("en-US")+" runs",gray,"Menlo")}
  </svg>`;
  writeFileSync(file(path),execFileSync("rsvg-convert",[],{input}));
}
const pct = arm => (100*arm.passed/taskCount).toFixed(1)+"%";
function gain(y,label,from,to,delta,highlight) {
  return text(490,y,30,label,white,"Arial",700)+
    text(490,y+37,23,pct(from)+" → "+pct(to),gray)+
    bar(490,y+56,460*delta/memory,highlight)+
    text(1148,y+82,34,"+"+(100*delta/taskCount).toFixed(1)+" pp",highlight?mint:white,"Arial",700,"end");
}
render("src/og-convergent-memory-bench.png",
  text(50,181,66,"Can memory beat a model upgrade?",white,"Georgia")+
  text(45,414,228,memory/upgrade+"×",mint,"Arial",700)+
  text(59,467,33,"the pass-rate gain",white,"Georgia")+
  text(59,507,33,"of the Sonnet upgrade",white,"Georgia")+
  gain(269,"Sonnet 5.5 → 5.6",old,control,upgrade,false)+
  gain(425,"Sonnet 5.6 + verified memory",control,treatment,memory,true));
render("glm-vs-sonnet.png",
  text(50,167,57,"With verified memory, GLM Flash",white,"Georgia")+
  text(50,231,57,"beat unassisted Sonnet 5.6",white,"Georgia")+
  text(52,294,20,"PASS RATE",gray,"Menlo")+
  [["GLM 5.3 Flash alone",glm.control],["Sonnet 5.6 alone",control],["GLM 5.3 Flash + memory",glm.treatment]].map(([label,arm],i)=>{
    const y=353+72*i;
    return text(52,y,29,label)+bar(420,y-24,580*arm.passed/taskCount,i===2)+
      text(1148,y,36,pct(arm),i===2?mint:white,"Arial",700,"end");
  }).join(""));
