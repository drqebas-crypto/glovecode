. "$(dirname "$0")/env.sh"
BIN=$1
D=$HANDS_TEST_DIR; SOCK=$D/smoke.sock; rm -f $SOCK
export BUN_JSC_gcMaxHeapSize=268435456 OPENCODE_DISABLE_LSP_DOWNLOAD=true XDG_DATA_HOME=$HANDS_STATE_DIR/data XDG_CONFIG_HOME=$HANDS_STATE_DIR/config XDG_CACHE_HOME=$HANDS_STATE_DIR/cache XDG_STATE_HOME=$HANDS_STATE_DIR/state TMPDIR=$D
export PATH=$HANDS_STATE_DIR/bin:$HANDS_BUN_DIR:/usr/local/bin:/usr/bin:/bin
mkdir -p $XDG_STATE_HOME; cd $XDG_STATE_HOME
"$BIN" serve --socket $SOCK --max-instances 3 --idle-ttl-ms 1800000 --default-timeout-ms 30000 > $D/smoke-server.log 2>&1 &
SP=$!; for i in $(seq 1 50); do [ -S $SOCK ] && break; sleep 0.2; done; sleep 1
C="python3 $HERE/../client/hands-client --socket $SOCK"
ok=1
chk() { echo "--- $1 (rc=$2)"; echo "$3" | cut -c1-300; [ "$2" = 0 ] || ok=0; }
o=$($C health 2>&1); chk health $? "$o"
o=$($C call write --ws demo --create-ws --args-json '{"filePath":"hello.py","content":"print(\"hello-from-glovecode\")\n"}' 2>&1); chk write $? "$o"
o=$($C call bash --ws demo --args-json '{"command":"python3 hello.py"}' 2>&1); rc=$?; chk python3-via-bash $rc "$o"
echo "$o" | grep -q hello-from-glovecode || { echo "python output missing"; ok=0; }
o=$($C evict --ws demo 2>&1); chk evict $? "$o"
kill -TERM $SP 2>/dev/null; wait $SP 2>/dev/null
if [ $ok = 1 ]; then echo "SMOKE-DONE all-ok"; else echo "SMOKE-DONE FAILED"; fi
