D=/tmp/opencode-hands; G=$D/rt-proj-h3; BUN=/home/ubuntu/.bun/bin/bun; CFG=$D/h-cfg3; FB=$D/h-fakebin
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=$CFG XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache
cd /tmp; rm -rf $G $CFG $FB; mkdir -p $G $CFG/opencode $FB; echo hi > $G/a.txt; echo 'module x' > $G/go.mod; printf 'package x\n' > $G/x.go
printf '#!/bin/sh\nsleep 300\n' > $FB/gopls; chmod 755 $FB/gopls
cp /tmp/h2/h-coll2.mjs $D/h-coll2.mjs
export PATH=$FB:/home/ubuntu/.local/state/opencode-hands/bin:/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
cat > $CFG/opencode/opencode.json <<J
{"mcp":{"a":{"type":"local","command":["$BUN","$D/h-coll2.mjs","b__c"],"enabled":true},"a__b":{"type":"local","command":["$BUN","$D/h-coll2.mjs","c"],"enabled":true}}}
J
SOCK=$D/rt-2h3.sock; rm -f $SOCK
cd /home/ubuntu/.local/state/opencode-hands 2>/dev/null || cd /tmp
"$@" serve --socket $SOCK --max-instances 3 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/2h3-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
echo "binary: $(sha256sum "$1" | cut -c1-16)"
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
def short(j): return ("OK "+json.dumps(j["result"])[:300]) if j["ok"] else "ERR "+j["error"]["code"]+" | "+j["error"]["message"][:110]
def call(t,a,**k): return raw(op="call",tool=t,cwd=G,args=a,**k)
def hl():
    h=raw(op="health")["result"]; return h.get("counters",{}).get("slot_resets","n/a"), h.get("retained_file_times","n/a"), [w["file_times"] for w in h["warm_instances"]]
print("W1 read x.go:",short(call("read",{"filePath":G+"/x.go"},timeout_ms=30000))[:60])
print("W2 read a.txt:",short(call("read",{"filePath":G+"/a.txt"},timeout_ms=30000))[:60])
print("W3 health before (slot_resets, retained, file_times per slot):",hl())
t=time.time(); j=call("edit",{"filePath":G+"/x.go","oldString":"package x","newString":"package x // c"},timeout_ms=2000); print("W4 edit x.go with hung LSP, timeout_ms 2000 (expect WALL-class error):",short(j),"| %.1fs"%(time.time()-t))
import subprocess; print("   fake gopls procs:",subprocess.run("pgrep -f \"sleep 300\" | wc -l",shell=True,capture_output=True,text=True).stdout.strip()); time.sleep(2); print("W5 health after reset (slot_resets, retained, file_times per slot):",hl())
j=call("edit",{"filePath":G+"/a.txt","oldString":"hi","newString":"hello"},timeout_ms=30000); print("W6 edit a.txt WITHOUT re-read after the reset (2H expects OK, rev 5 EDIT_REQUIRES_READ):",short(j)[:120])
print("W7 health end:",hl())
# collision
for label,kw in (("C1 connect a",dict(op="mcp_connect",server="a")),("C2 connect a__b",dict(op="mcp_connect",server="a__b")),("C3 refresh",dict(op="mcp_refresh")),("C4 status",dict(op="mcp_status"))):
    j=raw(cwd=G,**kw); print(label,"->",short(j))
j=call("mcp__a__b__c",{}); print("C5 call collided name ->",short(j))
PY
kill -TERM $SP; for i in $(seq 1 30); do kill -0 $SP 2>/dev/null || break; sleep 0.2; done; kill -0 $SP 2>/dev/null && echo STILL || echo "server exited"
tail -12 $D/2h3-server.log | cut -c1-200
echo "leftover fake gopls: $(pgrep -u ubuntu -f 'sleep 300' | wc -l)"; pkill -u ubuntu -f 'sleep 300'
rm -rf $G $CFG $FB $D/h-coll2.mjs
