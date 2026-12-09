D=/tmp/opencode-hands; G=$D/rt-proj-f; BUN=/home/ubuntu/.bun/bin/bun
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=/home/ubuntu/.local/state/opencode-hands/config XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache
export PATH=/home/ubuntu/.local/state/opencode-hands/bin:/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
cd /tmp; rm -rf $G; mkdir -p $G; echo hi > $G/a.txt
SOCK=$D/rt-2f.sock; rm -f $SOCK
cd /home/ubuntu/.local/state/opencode-hands 2>/dev/null || cd /tmp
"$@" serve --socket $SOCK --max-instances 3 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/2f-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
python3 -u - <<PY
import socket,json
SOCK="$SOCK"; G="$G"
def raw(**k):
    s=socket.socket(socket.AF_UNIX); s.settimeout(60); s.connect(SOCK)
    s.sendall((json.dumps(dict(id="x",**k))+"\n").encode()); b=b""
    while b"\n" not in b:
        d=s.recv(1<<20)
        if not d: break
        b+=d
    return json.loads(b)
def c(t,a): 
    j=raw(op="call",tool=t,cwd=G,timeout_ms=30000,args=a)
    return ("OK "+str(j["result"]["output"])[:80]) if j["ok"] else "ERR "+j["error"]["code"]+" | "+j["error"]["message"][:70]
names=[t["name"] for t in raw(op="list",cwd=G)["result"]]
print("list:",names)
print("not listed task/question/plan/execute/websearch:",[n for n in ("task","question","plan","execute","websearch") if n in names]==[])
for t,a in (("task",{"description":"d","prompt":"p","subagent_type":"general"}),("question",{"questions":[]}),("plan",{}),("execute",{"code":"1"}),("websearch",{"query":"x"}),("task",{}),("nope",{})):
    print(t,"->",c(t,a))
print("invalid ->",c("invalid",{"tool":"read","error":"missing filePath"}))
print("invalid bad args ->",c("invalid",{"tool":1}))
print("regression bash/grep/write/todowrite/webfetch:",c("bash",{"command":"cat a.txt"})[:30],c("grep",{"pattern":"hi"})[:20],c("write",{"filePath":"n.txt","content":"x"})[:20],c("todowrite",{"todos":[]})[:8],c("webfetch",{"url":"https://10.0.0.1/"})[:30])
PY
kill -TERM $SP; for i in $(seq 1 30); do kill -0 $SP 2>/dev/null || break; sleep 0.2; done; kill -0 $SP 2>/dev/null && echo STILL || echo "server exited"
rm -rf $G
