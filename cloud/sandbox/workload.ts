// Fixed pilot workloads shared by the Agent test and the Worker. The endpoint
// never accepts script text, executable paths or shell fragments from clients.
const build = `node --disable-warning=ExperimentalWarning -e 'const fs=require("node:fs"), mod=require("node:module");
const begin=performance.now();let files=0;
for(const path of fs.readdirSync("compute",{recursive:true})){
  if(!path.endsWith(".ts")) continue;
  const out="dist/"+path.slice(0,-3)+".mjs";
  fs.mkdirSync(require("node:path").dirname(out),{recursive:true});
  fs.writeFileSync(out,mod.stripTypeScriptTypes(fs.readFileSync("compute/"+path,"utf8")));
  files++;
}
console.log("build",files,Math.round(performance.now()-begin));' && node --check dist/canonical.mjs`;

export const workloads = {
  cold:
    'test ! -e .git && test ! -e .env && test ! -e private.fixture && test "$(cat notes)" = first && echo warm > "$HOME/sentinel" && echo ok > result && ' +
    build,
  warm:
    'test "$(cat notes)" = second && test -e dist/canonical.mjs && test -e "$HOME/sentinel" && node -p "Date.now()" > seen && ' +
    build,
  recover:
    'test ! -e "$HOME/sentinel" && test ! -e dist/canonical.mjs && test "$(cat notes)" = second && grep -q ok result && echo continued > next',
};
export const outputs = { cold: "result", warm: "seen", recover: "next" };
export type Step = keyof typeof workloads;

// Only the selected TypeScript sources and two fixture files cross the network.
// Recheck the full source digest in the VM even when sending just the edit.
export const materialize = String.raw`
const fs=require("node:fs"), hash=require("node:crypto").createHash("sha256");
const {notes,result,sources,digest}=JSON.parse(fs.readFileSync(0,"utf8"));
if(!["first","second"].includes(notes.trim()) || (result!=null && result!=="ok\n")) process.exit(2);
if(sources){
  for(const [name,body] of sources){
    if(!/^(?:[a-zA-Z0-9_-]+\/)*[\w.-]+\.ts$/.test(name)) process.exit(3);
    const path="compute/"+name;
    fs.mkdirSync(require("node:path").dirname(path),{recursive:true});
    fs.writeFileSync(path,body,{flag:"wx"});
  }
}
const stored=fs.readdirSync("compute",{recursive:true}).filter(p=>p.endsWith(".ts")).sort()
  .map(name=>[name,fs.readFileSync("compute/"+name,"utf8")]);
if(hash.update(JSON.stringify(stored)).digest("hex")!==digest) process.exit(4);
fs.writeFileSync("notes",notes);
if(result) fs.writeFileSync("result",result);
`;
