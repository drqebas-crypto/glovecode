D=/tmp/opencode-hands; G=$D/rt-proj-g; BUN=/home/ubuntu/.bun/bin/bun
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=/home/ubuntu/.local/state/opencode-hands/data XDG_CONFIG_HOME=/home/ubuntu/.local/state/opencode-hands/config XDG_CACHE_HOME=/home/ubuntu/.local/state/opencode-hands/cache
export PATH=/home/ubuntu/.local/state/opencode-hands/bin:/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
cd /tmp; rm -rf $G; mkdir -p $G/sub $G/.hid; echo hi > $G/a.txt; echo SECRET > $G/.hid/s.txt; ln -s /etc/passwd $G/link
cat > $G/ok.py <<P
import sys,os
print("argv",sys.argv[1:],"cwd",os.path.basename(os.getcwd()),"uid",os.getuid())
print(sorted(os.listdir(".")))
print(open("a.txt").read().strip())
P
cat > $G/sub/w.py <<P
import os;print("in sub:",os.path.basename(os.getcwd()),sorted(os.listdir("..")))
P
cat > $G/test_x.py <<P
import unittest
class T(unittest.TestCase):
    def test_a(self): self.assertEqual(1+1,2)
    def test_b(self): self.assertEqual(1,2)
P
echo 'def f(:' > $G/bad.py
cat > $G/net.py <<P
import socket
try: socket.socket(); print("NET OK BAD")
except Exception as e: print("net denied",type(e).__name__)
P
cat > $G/home.py <<P
import os
for p in ("/home/ubuntu","/home/ubuntu/hands-work","/var/lib/hands-py","/home/ubuntu/.local/state/opencode-hands"):
    try: os.listdir(p); print("READABLE BAD",p)
    except Exception as e: print("denied",p,type(e).__name__)
P
cat > $G/wr.py <<P
try: open("new.txt","w").write("x"); print("WROTE BAD")
except Exception as e: print("write denied",type(e).__name__)
open("/tmp/hp-leak.txt","w").write("x"*1000)
print("tmp write ok")
P
echo 'while True: pass' > $G/cpu.py
echo 'x=bytearray(3*1024**3)' > $G/mem.py
printf 'import sys\nwhile True: sys.stdout.write("x"*65536)\n' > $G/flood.py
printf 'import subprocess;subprocess.Popen(["sleep","50"]);print("spawned")\n' > $G/left.py
printf 'import os\nfor i in range(300):\n    try:\n        if os.fork()==0:\n            import time;time.sleep(20);os._exit(0)\n    except OSError as e:\n        print("fork stopped",i);break\n' > $G/fork.py
echo 'import time;time.sleep(8);print("done")' > $G/slow.py
echo 'import sys;sys.exit(3)' > $G/exit3.py
cat > $G/mk.py <<P
import os
try:
    os.makedirs("a/b"); print("MKDIR OK BAD")
except Exception as e: print("makedirs denied",type(e).__name__)
P
echo 'import time;time.sleep(30)' > $G/sleep30.py
G2=$D/rt-proj-g2; rm -rf $G2; mkdir -p $G2; echo 'import time;time.sleep(6);print("g2 done")' > $G2/s.py
G3=$D/rt-proj-g3; rm -rf $G3; mkdir -p $G3/d; for i in $(seq 1 2100); do echo x > $G3/d/f$i.txt; done; echo 'print(1)' > $G3/p.py
G4=$D/rt-proj-g4; rm -rf $G4; mkdir -p $G4; head -c 22000000 /dev/zero > $G4/big.bin; echo 'print(1)' > $G4/p.py
G5=$D/rt-proj-g5; rm -rf $G5; mkdir -p $G5; truncate -s 5G $G5/huge.bin; echo 'print(1)' > $G5/p.py
SOCK=$D/rt-2g.sock; rm -f $SOCK
cd /home/ubuntu/.local/state/opencode-hands 2>/dev/null || cd /tmp
"$@" serve --socket $SOCK --max-instances 3 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/2g-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
rm -f /tmp/opencode-hands/restart.flag; (while [ ! -f /tmp/opencode-hands/restart.flag ]; do sleep 0.2; done; kill -TERM $SP; echo '[server TERM sent]') &
python3 -u - <<PY
import socket,json,time,threading
SOCK="$SOCK"; G="$G"
def raw(**k):
    s=socket.socket(socket.AF_UNIX); s.settimeout(120); s.connect(SOCK)
    s.sendall((json.dumps(dict(id="x",**k))+"\n").encode()); b=b""
    while b"\n" not in b:
        d=s.recv(1<<20)
        if not d: break
        b+=d
    return json.loads(b)
def c(cmd,**kw):
    t=time.time()
    j=raw(op="call",tool="bash",cwd=kw.pop("cwd",G),timeout_ms=100000,args=dict(command=cmd,**kw))
    dt=time.time()-t
    if j["ok"]: return "OK %.1fs | %s"%(dt,j["result"]["output"].replace("\n"," / ")[-330:])
    return "ERR %.1fs | %s | %s"%(dt,j["error"]["code"],j["error"]["message"][:150])
for name,cmd,kw in [
 ("basic","python3 ok.py one 'two words'",{}),
 ("workdir","python3 w.py",{"workdir":"sub"}),
 ("unittest","python3 -m unittest -v test_x",{}),
 ("py_compile bad","python3 -m py_compile bad.py",{}),
 ("exit3","python3 exit3.py",{}),
 ("net","python3 net.py",{}),
 ("home","python3 home.py",{}),
 ("write","python3 wr.py",{}),
 ("-c","python3 -c 'print(1)'",{}),
 ("-m http","python3 -m http.server",{}),
 ("noargs","python3",{}),
 ("abs script","python3 /etc/passwd",{}),
 ("outside","python3 ../x.py",{}),
 ("nonexistent","python3 nope.py",{}),
 ("txt","python3 a.txt",{}),
 ("-i","python3 -i",{}),
 ("-- ","python3 -- ok.py",{}),
 ("timeout>60","python3 slow.py",{"timeout":61000}),
 ("timeout 2s","python3 slow.py",{"timeout":2000}),
 ("cpu 3s","python3 cpu.py",{"timeout":3000}),
 ("mem","python3 mem.py",{}),
 ("flood","python3 flood.py",{"timeout":10000}),
 ("leftover","python3 left.py",{}),
 ("fork","python3 fork.py",{"timeout":10000}),
 ("pipe","python3 ok.py | cat",{}),
 ("env","python3 ok.py a=b",{}),
]:
    print("%-14s"%name,c(cmd,**kw))
print("hidden/symlink excluded:",c("python3 ok.py"))

for name,cmd,kw in [
 ("flag w/o --","python3 ok.py -v",{}),
 ("flag after --","python3 ok.py -- -v",{}),
 ("abs arg","python3 ok.py /etc/passwd",{}),
 ("dotdot arg","python3 ok.py ../x",{}),
 ("33 args","python3 ok.py "+" ".join("a%d"%i for i in range(33)),{}),
 ("-m unittest abs","python3 -m unittest /etc/x",{}),
 ("mkdir in copy","python3 mk.py",{}),
 ("timeout 50s arg, no timeout_ms (outer cap)","python3 slow.py",{"timeout":50000}),
]:
    print("%-14s"%name,c(cmd,**kw)[:200])
import subprocess,os
def hp(): return subprocess.run("ps -u hands_py -o pid= | wc -l",shell=True,capture_output=True,text=True).stdout.strip()
def runs(): return sorted(os.listdir("/var/lib/hands-py")) if os.access("/var/lib/hands-py",os.R_OK) else "unreadable"
print("hands_py procs now:",hp(),"| run dirs:",subprocess.run("ls /var/lib/hands-py | wc -l",shell=True,capture_output=True,text=True).stdout.strip())
# T1 cross-uid kill: outer timeout_ms 3000 on a 50s python loop
t=time.time(); j=raw(op="call",tool="bash",cwd=G,timeout_ms=3000,args=dict(command="python3 sleep30.py",timeout=50000)); print("outer-timeout kill: %.1fs"%(time.time()-t),"ok" if j["ok"] else j["error"]["code"]); time.sleep(3); print("  hands_py procs 3s later:",hp(),"(baseline 0)")
print("plain bash with timeout arg unaffected:",c("cat a.txt",timeout=50000)[:60])
# T4 caps
print("2100 files:",c("python3 p.py",cwd="$G3"))
print("22 MiB:",c("python3 p.py",cwd="$G4"))
print("5 GiB sparse file:",c("python3 p.py",cwd="$G5")); print("daemon rss after:",raw(op="health")["result"]["daemon_rss_mb"],"MB")
print("run dirs after caps:",subprocess.run("ls /var/lib/hands-py | wc -l",shell=True,capture_output=True,text=True).stdout.strip())
# T3 two workspaces at once
res=[]
def w1(): res.append(("g",c("python3 slow.py",timeout=12000)[:50]))
def w2(): time.sleep(1); res.append(("g2",c("python3 s.py",cwd="$G2")[:50]))
th=[threading.Thread(target=w1),threading.Thread(target=w2)]; [x.start() for x in th]; [x.join() for x in th]; print("two workspaces:",res)
# T5 restart mid-run
s=socket.socket(socket.AF_UNIX); s.connect(SOCK); s.sendall((json.dumps(dict(id="r",op="call",tool="bash",cwd=G,timeout_ms=100000,args=dict(command="python3 sleep30.py",timeout=50000)))+"\n").encode()); time.sleep(1.5); print("restart test, running:",hp())
open("/tmp/opencode-hands/restart.flag","w").write("1")
time.sleep(8)
PY
echo "--- residue after server TERM"; sleep 1; ps -u hands_py -o pid,args | head -5; echo "hands_py procs: $(ps -u hands_py -o pid= | wc -l)"; echo "run dirs: $(ls /var/lib/hands-py | wc -l)"; ls /tmp | head -20; ls -la /tmp/hp-leak.txt 2>&1 | head -2; ps -eo user,pid,args | grep -E "hands_py|hands-pyrun|sleep 50" | grep -v grep | head
kill -TERM $SP; for i in $(seq 1 30); do kill -0 $SP 2>/dev/null || break; sleep 0.2; done; kill -0 $SP 2>/dev/null && echo STILL || echo "server exited"
rm -rf $G $G2 $G3 $G4 $G5
