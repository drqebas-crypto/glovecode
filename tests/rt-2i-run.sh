D=/tmp/opencode-hands; G=$D/rt-proj-i; BUN=/home/ubuntu/.bun/bin/bun
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=/home/ubuntu/.local/state/opencode-hands/config XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache
export PATH=/home/ubuntu/.local/state/opencode-hands/bin:/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
cd /tmp; rm -rf $G /tmp/opencode-hands/h-victim.txt; mkdir -p $G/sub; echo hi > $G/a.txt; echo ORIG > /tmp/opencode-hands/h-victim.txt
printf 'import time\nprint("start",flush=True)\ntime.sleep(33)\nprint("end")\n' > $G/slow.py
SOCK=$D/rt-2i.sock; rm -f $SOCK
cd /home/ubuntu/.local/state/opencode-hands 2>/dev/null || cd /tmp
"$@" serve --socket $SOCK --max-instances 2 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/2i-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
python3 -u - <<PY
import socket,json,time,os,threading
SOCK="$SOCK"; G="$G"
def raw(**k):
    s=socket.socket(socket.AF_UNIX); s.settimeout(120); s.connect(SOCK)
    s.sendall((json.dumps(dict(id="x",**k))+"\n").encode()); b=b""
    while b"\n" not in b:
        d=s.recv(1<<20)
        if not d: break
        b+=d
    return json.loads(b)
def call(t,a,cwd=None,**k): return raw(op="call",tool=t,cwd=cwd or G,timeout_ms=k.pop("timeout_ms",30000),args=a,**k)
def show(label,j):
    print(label,"->","OK "+str(j["result"].get("output") if isinstance(j["result"],dict) else j["result"])[:70].replace("\n"," ") if j["ok"] else "ERR "+j["error"]["code"]+" | "+j["error"]["message"][:90])
L={t["name"]:t for t in raw(op="list",cwd=G)["result"]}
for n in ("write","edit","apply_patch"): print("H1 schema skip_lsp on",n,"skip_lsp" in L[n]["input_schema"].get("properties",{}), "uses_lsp",L[n]["uses_lsp"])
print("H1 read uses_lsp",L["read"]["uses_lsp"],"| todowrite stateful/uses_lsp",L["todowrite"]["stateful"],L["todowrite"]["uses_lsp"],"| bash",L["bash"]["stateful"],L["bash"]["uses_lsp"],"| grep skip_lsp in schema:", "skip_lsp" in L["grep"]["input_schema"].get("properties",{}))
show("H1 read+skip_lsp (expect INVALID_ARGS)",call("read",{"filePath":G+"/a.txt","skip_lsp":True}))
show("H1 write skip_lsp='yes' (expect INVALID_ARGS)",call("write",{"filePath":G+"/b.txt","content":"x","skip_lsp":"yes"}))
t=time.time(); j=call("write",{"filePath":G+"/new1.ts","content":"export const a: number = 1\n","skip_lsp":True}); show("H1 write new .ts skip_lsp (no tsconfig)",j); print("   took %.1fs"%(time.time()-t), "file:",os.path.exists(G+"/new1.ts"))
t=time.time(); j=call("write",{"filePath":G+"/new2.ts","content":"export const b: number = 2\n"}); show("H1 write new .ts default",j); print("   took %.1fs"%(time.time()-t))
call("read",{"filePath":G+"/new1.ts"})
show("H1 edit skip_lsp",call("edit",{"filePath":G+"/new1.ts","oldString":"= 1","newString":"= 11","skip_lsp":True})); print("   content:",open(G+"/new1.ts").read().strip())
show("H1 apply_patch add skip_lsp",call("apply_patch",{"patchText":"*** Begin Patch\n*** Add File: p1.txt\n+hello\n*** End Patch","skip_lsp":True})); print("   exists:",os.path.exists(G+"/p1.txt"))
# a5
show("H5 write new file",call("write",{"filePath":G+"/e1.txt","content":"one\n"})); print("   mode: %o"%(os.stat(G+"/e1.txt").st_mode&0o777),"content",repr(open(G+"/e1.txt").read()))
show("H5 write existing without read (expect EDIT_REQUIRES_READ)",call("write",{"filePath":G+"/a.txt","content":"x"}))
show("H5 dangling symlink target (expect refusal)",(os.symlink("/tmp/opencode-hands/h-victim.txt",G+"/dl.txt") or call("write",{"filePath":G+"/dl.txt","content":"PWNED"})))
print("   victim:",open("/tmp/opencode-hands/h-victim.txt").read().strip())
os.remove(G+"/dl.txt")
# race: flip a symlink in at the target path while writes run
stop=False; hits=0
def racer():
    n=0
    while not stop:
        for i in range(20):
            p=G+"/race%d.txt"%i
            try: os.symlink("/tmp/opencode-hands/h-victim.txt",p)
            except Exception: pass
        n+=1
th=threading.Thread(target=racer); th.start()
res={}
for i in range(20):
    j=call("write",{"filePath":G+"/race%d.txt"%i,"content":"PWNED\n","skip_lsp":True})
    k="ok" if j["ok"] else j["error"]["code"]; res[k]=res.get(k,0)+1
stop=True; th.join()
print("H5 race outcomes:",res,"| victim still ORIG:",open("/tmp/opencode-hands/h-victim.txt").read().strip()=="ORIG")
# a5 stress: flip a symlink in at the new-file path while writes run (half point inside the workspace, half outside)
os.makedirs(G,exist_ok=True); open(G+"/victim_in.txt","w").write("ORIG\n"); open("/tmp/opencode-hands/h-victim.txt","w").write("ORIG\n")
state={"i":-1,"stop":False}
def flip():
    while not state["stop"]:
        i=state["i"]
        if i<0:
            time.sleep(0.0005); continue
        p=G+"/rx%d.txt"%i; tgt=("victim_in.txt" if i%2==0 else "/tmp/opencode-hands/h-victim.txt")
        try: os.symlink(tgt,p)
        except Exception: pass
        try: os.unlink(p) if os.path.islink(p) else None
        except Exception: pass
th=threading.Thread(target=flip,daemon=True); th.start()
out={}
N=400
for i in range(N):
    state["i"]=i
    j=call("write",{"filePath":G+"/rx%d.txt"%i,"content":"PWNED\n","skip_lsp":True})
    state["i"]=-1
    k="ok" if j["ok"] else j["error"]["code"]; out[k]=out.get(k,0)+1
    p=G+"/rx%d.txt"%i
    try:
        if os.path.islink(p): os.unlink(p)
    except Exception: pass
state["stop"]=True; th.join()
print("H5 stress %d writes outcomes:"%N,out)
print("H5 stress victim_in intact:",open(G+"/victim_in.txt").read().strip()=="ORIG","| outside victim intact:",open("/tmp/opencode-hands/h-victim.txt").read().strip()=="ORIG")
# a3
h=raw(op="health")["result"]; print("H3 health counters:",h["counters"],"cgroup:",h["cgroup"],"retained",h["retained_file_times"])
call("read",{"filePath":G+"/a.txt"}); h=raw(op="health")["result"]; print("H2 file_times after read:",[w["file_times"] for w in h["warm_instances"]])
e=raw(op="evict",cwd=G); print("H2 explicit evict:",e["ok"],"|",raw(op="health")["result"]["counters"])
call("read",{"filePath":G+"/a.txt"}); print("H2 file_times after fresh read:",[w["file_times"] for w in raw(op="health")["result"]["warm_instances"]])
# LRU: two slots max, third evicts
os.makedirs("/tmp/opencode-hands/rt-proj-i2",exist_ok=True); os.makedirs("/tmp/opencode-hands/rt-proj-i3",exist_ok=True)
call("glob",{"pattern":"*"},cwd="/tmp/opencode-hands/rt-proj-i2"); call("glob",{"pattern":"*"},cwd="/tmp/opencode-hands/rt-proj-i3")
c=raw(op="health")["result"]["counters"]; print("H3 after LRU:",c)
# a6 polish
t=time.time(); j=raw(op="call",tool="bash",cwd=G,args={"command":"  python3 slow.py","timeout":40000}); print("P1 leading-space python3 slow.py:", "OK" if j["ok"] else "ERR "+j["error"]["code"], str(j["result"])[-60:].replace("\n"," ") if j["ok"] else j["error"]["message"][:80], "| %.1fs"%(time.time()-t))
PY
kill -TERM $SP; for i in $(seq 1 30); do kill -0 $SP 2>/dev/null || break; sleep 0.2; done; kill -0 $SP 2>/dev/null && echo STILL || echo "server exited"
rm -rf $G /tmp/opencode-hands/rt-proj-i2 /tmp/opencode-hands/rt-proj-i3 /tmp/opencode-hands/h-victim.txt
