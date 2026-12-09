D=/tmp/opencode-hands; G=$D/rt-proj-h; BUN=/home/ubuntu/.bun/bin/bun; CFG=$D/h-cfg
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=$CFG XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache
export PATH=/home/ubuntu/.local/state/opencode-hands/bin:/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
cd /tmp; rm -rf $G $CFG; mkdir -p $G $CFG/opencode; echo hi > $G/a.txt
printf 'import subprocess;subprocess.Popen(["sleep","50"]);print("spawned")\n' > $G/left.py
printf 'print("plain")\n' > $G/plain.py
cp /tmp/h2/h-coll.mjs $D/h-coll.mjs
cat > $CFG/opencode/opencode.json <<J
{"mcp":{"coll":{"type":"local","command":["$BUN","$D/h-coll.mjs"],"enabled":true}}}
J
# sweep fixtures: one fresh, one 10 minutes old
mkdir -p /var/lib/hands-py/run-h2test-fresh /var/lib/hands-py/run-h2test-old; touch /var/lib/hands-py/run-h2test-fresh/f /var/lib/hands-py/run-h2test-old/f
touch -d '10 minutes ago' /var/lib/hands-py/run-h2test-old /var/lib/hands-py/run-h2test-old/f
SOCK=$D/rt-2h2.sock; rm -f $SOCK
cd /home/ubuntu/.local/state/opencode-hands 2>/dev/null || cd /tmp
"$@" serve --socket $SOCK --max-instances 2 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/2h2-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
echo "S1 sweep: fresh kept: $([ -d /var/lib/hands-py/run-h2test-fresh ] && echo yes || echo NO) | 10-min-old removed: $([ -d /var/lib/hands-py/run-h2test-old ] && echo NO || echo yes)"
python3 -u - <<PY
import socket,json,time
SOCK="$SOCK"; G="$G"
def raw(**k):
    s=socket.socket(socket.AF_UNIX); s.settimeout(120); s.connect(SOCK)
    s.sendall((json.dumps(dict(id="x",**k))+"\n").encode()); b=b""
    while b"\n" not in b:
        d=s.recv(1<<20)
        if not d: break
        b+=d
    return json.loads(b)
def short(j): return ("OK "+json.dumps(j["result"])[:330]) if j["ok"] else "ERR "+j["error"]["code"]+" | "+j["error"]["message"][:120]
j=raw(op="mcp_connect",cwd=G,server="coll"); print("M1 connect my.srv ->",short(j))
j=raw(op="mcp_connect",cwd=G,server="coll"); print("M2 connect my_srv (collides) ->",short(j))
j=raw(op="mcp_refresh",cwd=G); print("M3 refresh ->",short(j))
j=raw(op="mcp_status",cwd=G); print("M4 status ->",short(j))
j=raw(op="call",tool="mcp__do_it",cwd=G,args={"text":"x"}); print("M5 call collided tool ->",short(j))
j=raw(op="mcp_disconnect",cwd=G,server="coll"); print("M6 disconnect my_srv ->",short(j))
j=raw(op="mcp_refresh",cwd=G); print("M7 refresh after collision gone (no key expected) ->",short(j))
j=raw(op="call",tool="bash",cwd=G,args={"command":"python3 left.py"}); r=j["result"]; print("L1 python leftover ->",("OK leftover_killed=%s"%r["metadata"].get("leftover_killed")+" | "+str(r["output"])[-110:].replace("\n"," ")) if j["ok"] else short(j))
j=raw(op="call",tool="bash",cwd=G,args={"command":"python3 plain.py"}); r=j["result"]; print("L2 python plain -> leftover_killed=%s"%r["metadata"].get("leftover_killed"))
PY
kill -TERM $SP; for i in $(seq 1 30); do kill -0 $SP 2>/dev/null || break; sleep 0.2; done; kill -0 $SP 2>/dev/null && echo STILL || echo "server exited"
rm -f $D/h-coll.mjs; rm -rf /var/lib/hands-py/run-h2test-fresh /var/lib/hands-py/run-h2test-old $G $CFG; echo "run dirs left: $(ls /var/lib/hands-py | wc -l)"
