# Throwaway test tool for PR #42: prints a fingerprint of a sandbox's T3 state (identity,
# projects, threads, checkouts) to diff between the box before delete and the restored box.
# Run inside the box, e.g. node dexec.mjs <sandboxId> "$(cat fingerprint.sh)".
export NODE_NO_WARNINGS=1 B=/var/lib/t3/$T3CODE_ENVIRONMENT_ID
cat > /tmp/fp.js <<'JS'
const D=require("node:sqlite");const d=new D.DatabaseSync(process.argv[2],{readOnly:true});
const cols=(t)=>d.prepare(`pragma table_info(${t})`).all().map(c=>c.name);
console.log("projects",JSON.stringify(d.prepare("select project_id,title,workspace_root from projection_projects order by 1").all()));
console.log("threads",JSON.stringify(d.prepare("select thread_id,title,created_at from orchestration_v2_projection_threads order by 1").all()));
console.log("events",JSON.stringify(d.prepare("select count(*) n from orchestration_v2_events").all()));
const mc=cols("orchestration_v2_projection_messages"); 
console.log("messages",JSON.stringify(d.prepare(`select thread_id,count(*) n from orchestration_v2_projection_messages group by 1 order by 1`).all()), mc.join(","));
JS
echo "== identity"; cat $B/userdata/environment-id; echo; ls $B/userdata/secrets | sort | while read f; do echo "$f $(sha256sum < $B/userdata/secrets/$f | cut -c1-12)"; done
echo "== db"; node /tmp/fp.js $B/userdata/statev2.sqlite
for d in /root/work/demo $(ls -d $B/worktrees/demo/* 2>/dev/null); do echo "== git $d"; git -C $d log --oneline | head; git -C $d branch --show-current; git -C $d status --porcelain; for f in README.md notes.md untracked.txt second.txt; do [ -f $d/$f ] && echo "$f $(sha256sum < $d/$f | cut -c1-12)"; done; done
echo "== home"; find /root/.claude/projects -type f 2>/dev/null | wc -l
