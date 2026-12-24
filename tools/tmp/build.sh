#!/bin/bash
# build.sh prepare|java|apk : arm64 development APK with its own package ID, installable next to a release.
set -eo pipefail
W=/mnt/w; R=$GITHUB_WORKSPACE; V=$(tr -d ' \n' < "$R/build/RELEASE"); S=$W/c/src; O=out/t
export DEPOT_TOOLS_UPDATE=0 PATH=$W/depot_tools:$PATH TARGET_ISDEBUG=false
# Only separates development builds; release builds use their own value.
export CROMITE_PREF_HASH_SEED_BIN=$(printf development | sha256sum | cut -c1-64)
note() { echo "=== $* $(date -u +%T) free $(df -h --output=avail $W | tail -1)"; }
case $1 in
prepare)
  git config --global user.name builder; git config --global user.email builder@localhost; git config --global --add safe.directory '*'
  git clone -q --depth 1 https://chromium.googlesource.com/chromium/tools/depot_tools.git $W/depot_tools
  echo ../../../../../usr/bin > $W/depot_tools/python3_bin_reldir.txt
  mkdir -p $S; cd $S; git init -q; git remote add origin https://chromium.googlesource.com/chromium/src.git
  git fetch -q --depth 1 origin "+refs/tags/$V:refs/tags/$V"; git checkout -q -f "$V"; note source
  cat > ../.gclient <<G
solutions = [{ "name": "src", "url": "https://chromium.googlesource.com/chromium/src.git@$(git rev-parse HEAD)", "deps_file": "DEPS", "managed": False,
  "custom_deps": {}, "custom_vars": { "checkout_android_prebuilts_build_tools": True, "checkout_telemetry_dependencies": False } }]
target_os=["android"]
G
  sudo build/install-build-deps.sh --no-prompt --no-chromeos-fonts > $W/deps.log 2>&1 || { tail -30 $W/deps.log; exit 1; }
  gclient sync -D --force --no-history --shallow --nohooks -j8 > $W/sync.log 2>&1 || { tail -40 $W/sync.log; exit 1; }
  note sync; gclient runhooks > $W/hooks.log 2>&1 || { tail -40 $W/hooks.log; exit 1; }
  for p in v8 third_party/devtools-frontend/src third_party/skia third_party/perfetto third_party/boringssl/src; do rm -rf $p/.git; git rm -rq --cached $p; done
  grep '\.patch$' $R/build/cromite_patches_list.txt | grep -v '^#' | while read -r f; do git apply --whitespace=nowarn "$R/build/patches/$f" || { echo "FAILED $f"; exit 9; }; done
  python3 tools/download_optimization_profile.py --newest_state=chrome/android/profiles/newest.txt --local_state=chrome/android/profiles/local.txt --output_name=chrome/android/profiles/afdo.prof --gs_url_base=chromeos-prebuilt/afdo-job/llvm
  note patched
  # The same old time on every input lets a later job continue from saved outputs.
  find . -path ./out -prune -o -print0 | xargs -0 -P4 -n 2000 touch -h -d @1700000000
  if [ -d "$W/saved" ]; then mkdir -p $O; cat $W/saved/out.* | zstd -d -T0 | tar xf - -C $O; rm -rf $W/saved; note restored
  else gn gen $O --args="target_os = \"android\" $(sed 's/"xyz.serenitty.browser"/"xyz.serenitty.browser.test"/' $R/build/cromite.gn_args) target_cpu = \"arm64\" is_official_build=false chrome_pgo_phase=0 use_thin_lto=false symbol_level=0 blink_symbol_level=0 generate_linker_map=false use_debug_fission=false enable_android_secondary_abi=true enable_check_raw_ptr_fields=false enable_check_raw_ref_fields=false is_debug=false treat_warnings_as_errors=true android_static_analysis=\"off\" enable_r8_tracerefs=true"; fi ;;
java)
  cd $S; note java; python3 $W/depot_tools/siso.py ninja -C $O --offline -k 0 chrome/android:chrome_java chrome/android:chrome_public_apk__compile_resources > $W/java.log 2>&1 || { grep -v "^\[[0-9]*/" $W/java.log | grep -v "^$" | head -300 | cut -c1-600; exit 1; }
  tail -5 $W/java.log; note java finished ;;
apk)
  cd $S; note apk; rc=0
  timeout -s INT "$2" python3 $W/depot_tools/siso.py ninja -C $O --offline -k 0 chrome_public_apk > $W/apk.log 2>&1 || rc=$?
  tail -c 6000 $W/apk.log; note "apk rc=$rc"; mkdir -p $W/up
  if [ $rc = 0 ]; then cp $O/apks/ChromePublic.apk $W/up/; echo "finished=true" >> "$GITHUB_OUTPUT"; exit 0; fi
  [ $rc = 124 ] || [ $rc = 130 ] || { grep -nE 'error:|FAILED' $W/apk.log | head -80; exit $rc; }
  echo "finished=false" >> "$GITHUB_OUTPUT"; tar cf - -C $O . | zstd -T0 -3 | split -b 1900M - $W/up/out.; note saved ;;
esac
