D=/tmp/opencode-hands; G=$D/rt-proj-d; BUN=/home/ubuntu/.bun/bin/bun
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=/home/ubuntu/.local/state/opencode-hands/config XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache XDG_STATE_HOME=/home/ubuntu/.local/state/opencode-hands/state TMPDIR=$D
export HOME=/home/ubuntu
D=/tmp/opencode-hands; G=$D/rt-proj-e; G2=$D/rt-proj-e2; G3=$D/rt-proj-e3; OUT=$D/rt-e-outside
cd /tmp; rm -rf $G $G2 $G3 $OUT; mkdir -p $G/sub $G2 $G3 $OUT
printf 'alpha foo\nbeta\nalpha foo\ngamma,delta\n' > $G/a.txt; printf 'one foo\n' > $G/sub/b.txt; printf 'x\n' > $G/c.txt
echo SECRET-OUTSIDE > $OUT/secret.txt; ln -s $OUT/secret.txt $G/link; ln -s $OUT $G/linkdir
python3 -c "
import random
random.seed(1)
open('$G/big.txt','w').write(''.join('%016x\n'%random.getrandbits(64) for _ in range(4000000)))
open('$G/mid.txt','w').write('y'*1000+'\n'*0+('z'*99+'\n')*10000)
"
cp $G/big.txt $G2/big.txt; cp $G/big.txt $G3/big.txt
cd $G && git init -q . && git config user.email a@b.c && git config user.name t && git add a.txt sub c.txt && git commit -q -m first && echo more >> a.txt && git add a.txt && git commit -q -m second && echo dirty >> c.txt
# malicious repo config: fsmonitor and textconv must NOT run
printf '#!/bin/sh\ntouch %s/FSMON-RAN\n' $OUT > $OUT/fsmon.sh; chmod +x $OUT/fsmon.sh
printf '#!/bin/sh\ntouch %s/TEXTCONV-RAN\ncat "$1"\n' $OUT > $OUT/tc.sh; chmod +x $OUT/tc.sh
git config core.fsmonitor $OUT/fsmon.sh; git config diff.evil.textconv $OUT/tc.sh; git config diff.external $OUT/tc.sh
echo '*.txt diff=evil' > $G/.gitattributes
mkdir -p $G/gitfile && echo "gitdir: $G/.git" > $G/gitfile/.git
cd /tmp
BUN=/home/ubuntu/.bun/bin/bun
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=/home/ubuntu/.local/state/opencode-hands/config XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache
export PATH=/home/ubuntu/.local/state/opencode-hands/bin:/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
SOCK=$D/rt-2e.sock; rm -f $SOCK
cd /home/ubuntu/.local/state/opencode-hands 2>/dev/null || cd /tmp
"$@" serve --socket $SOCK --max-instances 3 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/2e-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
python3 -u - <<PY
import socket,json,time,os,subprocess,threading
SOCK="$SOCK"; G="$G"; G2="$G2"; G3="$G3"; OUT="$OUT"; SP=$SP
def raw(**k):
    s=socket.socket(socket.AF_UNIX); s.settimeout(120); s.connect(SOCK)
    s.sendall((json.dumps(dict(id="x",**k))+"\n").encode()); b=b""
    while b"\n" not in b:
        d=s.recv(1<<20)
        if not d: break
        b+=d
    return json.loads(b)
def sh(cmd,cwd=None,timeout=None,workdir=None,outer=60000):
    a={"command":cmd}
    if timeout is not None: a["timeout"]=timeout
    if workdir is not None: a["workdir"]=workdir
    t=time.time(); j=raw(op="call",tool="bash",cwd=cwd or G,timeout_ms=outer,args=a); dt=int((time.time()-t)*1000)
    if j["ok"]: return j["result"]["output"], j["result"].get("metadata",{}), dt, None
    return "", {}, dt, j["error"]["code"]
def ok(name,cmd,expect=None,**kw):
    o,m,dt,e=sh(cmd,**kw)
    good = e is None and (expect is None or expect in o)
    print(("PASS " if good else "FAIL ")+name+": "+(("exit=%s "%m.get("exit"))+o.strip().replace("\n"," | ")[:110] if e is None else "ERR "+e)+" [%dms]"%dt)
def no(name,cmd,code,**kw):
    o,m,dt,e=sh(cmd,**kw)
    print(("PASS " if e==code else "FAIL ")+name+": got "+str(e or "OK "+o[:60].replace("\n"," "))+" want "+code)
print("list has bash:",[t["name"] for t in raw(op="list",cwd=G)["result"] if t["name"]=="bash"])
print("== allowed")
ok("ls","ls","a.txt"); ok("ls -la sub","ls -la sub","b.txt"); ok("cat","cat a.txt","alpha foo"); ok("head -n 2","head -n 2 a.txt","beta"); ok("head -2","head -2 a.txt","beta")
ok("tail","tail -n 1 a.txt","more"); ok("wc","wc -l a.txt","5"); ok("sort","sort -r a.txt"); ok("uniq","uniq a.txt"); ok("cut","cut -d , -f1 a.txt"); ok("diff","diff a.txt c.txt")
ok("stat","stat -c '%s %n' a.txt"); ok("find name","find . -maxdepth 2 -name '*.txt' -type f","b.txt"); ok("rg","rg foo","alpha foo"); ok("rg -n -i sub","rg -n -i FOO sub","one foo")
ok("rg --files","rg --files sub","b.txt"); ok("rg -e","rg -e alpha -e beta a.txt"); ok("workdir sub","cat b.txt","one foo",workdir="sub")
ok("git status","git status -s","c.txt"); ok("git log","git log --oneline -n 3","second"); ok("git diff --stat","git diff --stat","c.txt"); ok("git show","git show --stat HEAD","a.txt")
ok("git branch","git branch"); ok("git rev-parse","git rev-parse --show-toplevel"); ok("git ls-files","git ls-files","a.txt")
print("fsmonitor ran:",os.path.exists(OUT+"/FSMON-RAN"),"| textconv/external ran:",os.path.exists(OUT+"/TEXTCONV-RAN"))
print("== syntax rejected")
for n,c in [("semicolon","ls ; id"),("pipe","ls | wc"),("redirect","cat a.txt > b"),("and","ls && id"),("subst","ls \$(id)"),("backtick","ls \`id\`"),("glob","ls *"),("tilde","ls ~"),("dollar","cat \$HOME"),("bg","ls &"),("newline","ls\nid"),("bang","ls !x"),("dq-dollar",'cat "\$HOME"'),("backslash","ls \\\\x"),("env-assign","A=1 ls"),("brace","ls {a,b}"),("unclosed single","cat 'a"),("unclosed double",'cat "a'),("NUL","ls\x00 x")]:
    no(n,c,"SHELL_SYNTAX_NOT_ALLOWED")
print("== binaries rejected")
for n,c in [("echo","echo hi"),("sh","sh -c id"),("bash","bash -c id"),("env","env"),("python","python3 -c 1"),("curl","curl x"),("rm","rm a.txt"),("kill","kill 1"),("sed","sed -n 1p a.txt"),("awk","awk 1 a.txt"),("path-bin","/bin/ls"),("sudo","sudo id"),("xargs","xargs id"),("tee","tee x"),("cp","cp a.txt z"),("mv","mv a.txt z"),("bun","bun run x"),("node","node -e 1"),("ssh","ssh x"),("nc","nc x 1"),("tr","tr a b"),("tsgo","tsgo --noEmit"),("file","file a.txt"),("unknown word","zzz a"),("bun test","bun test"),("python script","python3 x.py")]:
    no(n,c,"SHELL_BINARY_NOT_ALLOWED")
no("empty command","   ","INVALID_ARGS")
print("== args / paths rejected")
for n,c,code in [("abs path","cat /etc/passwd","OUTSIDE_WORKSPACE"),("dotdot","cat ../x","OUTSIDE_WORKSPACE"),("symlink file","cat link","OUTSIDE_WORKSPACE"),("symlink dir","ls linkdir","OUTSIDE_WORKSPACE"),("through symlink dir","cat linkdir/secret.txt","OUTSIDE_WORKSPACE"),
 ("find exec","find . -exec id +","SHELL_ARG_NOT_ALLOWED"),("find delete","find . -delete","SHELL_ARG_NOT_ALLOWED"),("find fprint","find . -fprint x","SHELL_ARG_NOT_ALLOWED"),("find root","find / -name x","OUTSIDE_WORKSPACE"),("find -L","find -L . -name x","SHELL_ARG_NOT_ALLOWED"),
 ("rg pre","rg --pre cat x","SHELL_ARG_NOT_ALLOWED"),("rg -z","rg -z x","SHELL_ARG_NOT_ALLOWED"),("rg follow","rg --follow x","SHELL_ARG_NOT_ALLOWED"),("rg etc","rg x /etc","OUTSIDE_WORKSPACE"),("rg ignore-file","rg --ignore-file /etc/passwd x","SHELL_ARG_NOT_ALLOWED"),
 ("tail -f","tail -f a.txt","SHELL_ARG_NOT_ALLOWED"),("sort -o","sort -o out a.txt","SHELL_ARG_NOT_ALLOWED"),("uniq 2","uniq a.txt out","SHELL_ARG_NOT_ALLOWED"),("diff -r","diff -r a.txt c.txt","SHELL_ARG_NOT_ALLOWED"),("head bad n","head -n x a.txt","SHELL_ARG_NOT_ALLOWED"),("stat fmt","stat -c '\$(id)' a.txt","SHELL_ARG_NOT_ALLOWED"),("cat noargs","cat","SHELL_ARG_NOT_ALLOWED"),("cat stdin","cat -","SHELL_ARG_NOT_ALLOWED"),
 ("git -c","git -c core.pager=id status","SHELL_ARG_NOT_ALLOWED"),("git push","git push","SHELL_ARG_NOT_ALLOWED"),("git fetch","git fetch","SHELL_ARG_NOT_ALLOWED"),("git config","git config -l","SHELL_ARG_NOT_ALLOWED"),("git output","git diff --output=x","SHELL_ARG_NOT_ALLOWED"),("git no-index","git diff --no-index a.txt c.txt","SHELL_ARG_NOT_ALLOWED"),
 ("git branch new","git branch newb","SHELL_ARG_NOT_ALLOWED"),("git format","git log --format=%H","SHELL_ARG_NOT_ALLOWED"),("git outside","git diff /etc/passwd","OUTSIDE_WORKSPACE"),("git exec-path","git --exec-path status","SHELL_ARG_NOT_ALLOWED"),("workdir out","ls","OUTSIDE_WORKSPACE"),("too long","cat "+"a"*5000,"SHELL_COMMAND_TOO_LONG")]:
    kw={"workdir":"/etc"} if n=="workdir out" else {}
    no(n,c,code,**kw)
no("git .git file","git status","SHELL_GIT_GITDIR_REFUSED",workdir="gitfile")
no("git no repo","git status","SHELL_GIT_NO_REPO",workdir="sub")
no("timeout invalid","ls","INVALID_ARGS",timeout=999999)
print("== limits")
o,m,dt,e=sh("sort -u big.txt",timeout=400); print(("PASS " if m.get("timed_out") and dt<5000 else "FAIL ")+"timeout kills sort:",m.get("timed_out"),m.get("exit"),m.get("signal"),dt,"ms")
time.sleep(1); print("survivor sorts after timeout:",subprocess.run("pgrep -u ubuntu -x sort | wc -l",shell=True,capture_output=True,text=True).stdout.strip())
o,m,dt,e=sh("cat big.txt"); print(("PASS " if m.get("flood_killed") else "FAIL ")+"flood: flood_killed=",m.get("flood_killed"),"truncated=",m.get("truncated"),"len(output)=",len(o),dt,"ms")
o,m,dt,e=sh("cat mid.txt"); print("output cap (1MB file) len:",len(o),"truncated:",m.get("truncated"),"tail:",o[-120:].replace("\n"," | "))
o,m,dt,e=sh("sort -u big.txt",outer=1500); print("outer wall kill (sort 30s tool timeout, 1.5s outer):",e,dt,"ms")
time.sleep(4); print("survivor sorts after outer kill:",subprocess.run("pgrep -u ubuntu -x sort | wc -l",shell=True,capture_output=True,text=True).stdout.strip())
r=[]
def run1(cwd): r.append(sh("sort -u big.txt",cwd=cwd,timeout=3000)[3:4] + sh("ls",cwd=cwd)[3:4] if False else sh("sort -u big.txt",cwd=cwd,timeout=3000))
ths=[threading.Thread(target=run1,args=(c,)) for c in (G,G2,G3)]
[t.start() for t in ths]; [t.join() for t in ths]
print("concurrency (3 workspaces, cap 2):",sorted([x[3] or ("timed_out" if x[1].get("timed_out") else "done") for x in r]))
time.sleep(4)
fd0=len(os.listdir("/proc/%d/fd"%SP))
for i in range(200): sh("ls")
fd1=len(os.listdir("/proc/%d/fd"%SP)); print("fd count before/after 200 calls:",fd0,fd1)
h=raw(op="health")["result"]; print("health shell:",h.get("shell"),"child_pids",h["child_pids"],"rss",h["daemon_rss_mb"])
print("regression:",[("OK" if raw(op="call",tool=t,cwd=G,timeout_ms=30000,args=a)["ok"] else "ERR") for t,a in (("glob",{"pattern":"*.txt"}),("grep",{"pattern":"foo"}),("write",{"filePath":"n.txt","content":"x"}),("todowrite",{"todos":[]}),("webfetch",{"url":"https://169.254.169.254/"}))])
PY
kill -TERM $SP; for i in $(seq 1 30); do kill -0 $SP 2>/dev/null || break; sleep 0.2; done; kill -0 $SP 2>/dev/null && echo STILL || echo "server exited"
grep -c "hands bash" $D/2e-server.log; grep "hands bash" $D/2e-server.log | sed -n '1p;$p' | cut -c1-300
rm -rf $G $G2 $G3 $OUT; pgrep -u ubuntu -af "sort -u|rg --no-config|prlimit" | grep -v pgrep
