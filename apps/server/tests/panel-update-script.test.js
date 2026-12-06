import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const helper = path.resolve(import.meta.dirname, '../src/services/panel-update.sh');
const source = readFileSync(helper, 'utf8');
const bash = process.env.BASH_BIN || 'bash';
const UUID = '83eeb28d-d808-4ba5-a7c5-f7d9a7012864';
const INVOCATION = 'c'.repeat(32);
const OTHER_INVOCATION = 'd'.repeat(32);

// Git Bash 的子进程启动会和全量覆盖率抢占 Windows CPU；业务等待由替身控制。
vi.setConfig({ testTimeout: 120_000 });

function bashRun(args, options = {}) {
  const result = spawnSync(bash, args, { encoding: 'utf8', timeout: 90_000, ...options });
  if (result.error) throw result.error;
  return result;
}

const mocks = String.raw`
record() { printf '%s\n' "$*" >> "$FIXTURE/events"; }
stat() {
  case "$2" in
    %u:%a) printf '0:755\n' ;;
    '%u %a') printf '0 755\n' ;;
    %u) printf '0\n' ;;
    *) command stat "$@" ;;
  esac
}
timeout() { shift; "$@"; }
runuser() { shift 3; "$@"; }
flock() { [ "$SCENARIO" != busy ] && { [ "$TEST_WINDOWS" = 1 ] || command flock "$@"; }; }
mkdir() { if [ "$TEST_WINDOWS" = 1 ] && [ "$1" = -m ]; then shift 2; fi; command mkdir "$@"; }
chown() { :; }
chmod() { [ "$TEST_WINDOWS" = 1 ] || command chmod "$@"; }
sleep() { SECONDS=99999; }
sync() { [ "$1" = -f ] && [ -e "$3" ]; }
node() {
  case "$2" in
    *better-sqlite3*)
      record probe
      [ "$SCENARIO" != probe-fail ] ;;
    *) "$TEST_NODE" "$@" ;;
  esac
}
npm() {
  local arg user='' global=''
  record "npm $*"
  [ "$PWD" = "$TEST_CANDIDATE" ] && [[ " $* " = *' ci --omit=dev --ignore-scripts '* ]] || return 1
  for arg; do
    case "$arg" in
      --userconfig=*) user=@{arg#*=} ;;
      --globalconfig=*) global=@{arg#*=} ;;
    esac
  done
  if ! [[ "$user" = "$TEST_TMP/"* && "$global" = "$TEST_TMP/"* ]] ||
     [ ! -f "$user" ] || [ ! -f "$global" ] || [ -s "$user" ] || [ -s "$global" ] ||
     [ "$user" -ef "$global" ]; then
    printf '%s\n' 'npm 必须使用私有 tmp 中两个独立的空配置' >&2
    return 30
  fi
  record 'npm 双配置'
  [ "$SCENARIO" != npm-fail ] || return 1
  mkdir -p node_modules && printf candidate-deps > node_modules/identity
}
systemctl() {
  local action="$1" running pid stops=0
  shift
  case "$action:$*" in
    'show:-p WorkingDirectory --value mc-commander.service') printf '%s\n' "$MC_COMMANDER_DIR" ;;
    'show:-p User --value mc-commander.service') printf '%s\n' mc-commander ;;
    'show:-p KillMode --value mc-commander.service') printf '%s\n' process ;;
    'show:-p ExecStartPre --value mc-commander.service')
      printf 'argv[]=/bin/bash %s --check-start\n' "$FAKE_TRUST/panel-update.sh" ;;
    'show:-p LoadState --value mc-commander-update-candidate.service') printf '%s\n' not-found ;;
    'show:-p MainPID --value mc-commander.service') printf '%s\n' "$({ IFS= read -r running; IFS= read -r pid || true; printf '%s' "$pid"; } < "$FIXTURE/service")" ;;
    'show:-p ActiveState -p MainPID mc-commander.service')
      { IFS= read -r running; IFS= read -r pid || true; } < "$FIXTURE/service"
      printf 'MainPID=%s\nActiveState=%s\n' "$pid" "$running" ;;
    'stop:mc-commander-update-candidate.service') record 'stop builder' ;;
    'stop:mc-commander.service')
      [ ! -f "$FIXTURE/stops" ] || stops=$(< "$FIXTURE/stops")
      stops=$((stops + 1)); printf '%s' "$stops" > "$FIXTURE/stops"
      record 'stop panel'
      [ -f "$FAKE_TRUST/update-transaction/backup/node_modules/identity" ] || return 11
      [ "$SCENARIO" != stop-fail ] || return 12
      if [ "$SCENARIO" = rollback-stop-fail ] && [ "$stops" -gt 1 ]; then return 13; fi
      printf 'inactive\n0\n' > "$FIXTURE/service" ;;
    'reset-failed:mc-commander.service') : ;;
    'start:mc-commander.service')
      bash "$FAKE_TRUST/panel-update.sh" --check-start || return 43
      if [[ "$(< "$MC_COMMANDER_DIR/package.json")" == *0.19.1* ]]; then
        record 'start candidate'
        pid=200
        [ "$SCENARIO" != same-pid ] || pid=100
        printf 'active\n%s\n' "$pid" > "$FIXTURE/service"
      else
        record 'start old'
        printf 'active\n100\n' > "$FIXTURE/service"
      fi ;;
    *) record "意外 systemctl $action $*"; return 99 ;;
  esac
}
curl() {
  local out='' url='' running
  while [ "$#" -gt 0 ]; do
    case "$1" in -o) out="$2"; shift ;; https://*|http://*) url="$1" ;; esac
    shift
  done
  case "$url" in
    https://github.com/*/SHA256SUMS.txt)
      record '权威摘要'
      [ ! -e "$MC_COMMANDER_DIR/.update-request" ] || return 17
      grep -qx "operationId=$TEST_UUID" "$FAKE_TRUST/update-status" || return 18
      command cp "$FIXTURE/SHA256SUMS.txt" "$out" ;;
    https://gitee.com/*/mc-commander-server.tar.gz)
      record '镜像包'
      if [ "$SCENARIO" = mirror-mismatch ]; then printf 损坏 > "$out"; else command cp "$FIXTURE/fixture.tar.gz" "$out"; fi ;;
    https://github.com/*/mc-commander-server.tar.gz)
      record '权威包'
      command cp "$FIXTURE/fixture.tar.gz" "$out" ;;
    *localhost:25566/health)
      IFS= read -r running < "$FIXTURE/service"
      [ "$running" = active ] || return 22
      if [[ "$(< "$MC_COMMANDER_DIR/package.json")" == *0.19.1* ]]; then
        case "$SCENARIO" in
          health-fail|rollback-stop-fail) printf '{"status":"ok","data":{"status":"ok","version":"0.99.0"}}' ;;
          health-bad-status) printf '{"status":"error","data":{"status":"ok","version":"0.19.1"}}' ;;
          *) printf '{"status":"ok","data":{"status":"ok","version":"0.19.1"}}' ;;
        esac
      else
        record '旧 health'
        [ "$SCENARIO" != old-health-fail ] || return 25
        printf '{"status":"ok","data":{"status":"ok","version":"0.18.1"}}'
      fi ;;
    *localhost:25566/)
      command cp "$MC_COMMANDER_DIR/public/index.html" "$out" || return 24
      printf '200 text/html; charset=utf-8' ;;
    *localhost:25566/assets/*)
      record '浏览器入口'
      if [ "$SCENARIO" = asset-http-fail ] && [[ "$url" = *candidate.js ]]; then
        command cp "$MC_COMMANDER_DIR/public/index.html" "$out" || return 24
        printf '200 text/html; charset=utf-8'
      elif [ "$SCENARIO" = old-asset-http-fail ] && [[ "$url" = *app.js ]]; then
        return 24
      else
        command cp "$MC_COMMANDER_DIR/public/assets/@{url##*/}" "$out" || return 24
        printf '200 application/javascript; charset=utf-8'
      fi ;;
    *) record "意外 curl $url"; return 99 ;;
  esac
}
cp() {
  local src="@{@: -2:1}" dest="@{@: -1}" running
  case "$dest" in
    "$FAKE_TRUST/update-transaction/backup/"*)
      record "备份 @{dest##*/}"
      if [ "$SCENARIO" = backup-fail ] && [[ "$dest" == */node_modules ]]; then return 19; fi ;;
    "$MC_COMMANDER_DIR/"*)
      IFS= read -r running < "$FIXTURE/service"
      [ "$running" = inactive ] || { record '在线文件在运行中被写入'; return 97; }
      case "$src" in
        */candidate/*)
          record "投放 @{dest##*/}"
          if { [ "$SCENARIO" = partial ] || [ "$SCENARIO" = old-health-fail ] || [ "$SCENARIO" = old-asset-http-fail ]; } && [[ "$dest" == */package-lock.json ]]; then return 20; fi
          if [ "$SCENARIO" = kill ] && [[ "$dest" == */public ]]; then kill -KILL "$$"; fi ;;
        */backup/*) record "恢复 @{dest##*/}" ;;
      esac ;;
  esac
  command cp "$@"
}
tar() {
  [ "@{TEST_BUILDING:-0}" = 0 ] || return 29
  command tar "$@" || return
  if [[ " $* " = *' -xzf '* ]]; then record '预解包'; fi
}
systemd-run() {
  local opts="$*" code target
  if [[ "$opts" == *--archive-worker* ]]; then
    record '归档单元'
    [[ "$opts" == *'ExecStopPost=/bin/bash '*--recover-archive* ]] || return 28
    while [ "$1" != --archive-worker ]; do shift; done
    bash "$FAKE_TRUST/panel-update.sh" "$@"
    return
  fi
  local -A properties=()
  while [[ "@{1:-}" != /usr/bin/env ]]; do
    case "@{1:-}" in
      -p) properties["@{2%%=*}"]="@{2#*=}"; shift 2 ;;
      --unit=mc-commander-update-candidate.service|--wait|--collect|--quiet|--pipe) shift ;;
      *) return 27 ;;
    esac
  done
  [[ "@{properties[DynamicUser]:-}" = yes && "@{properties[PrivateTmp]:-}" = yes &&
     "@{properties[InaccessiblePaths]:-}" = "$MC_COMMANDER_DIR" ]] || return 27
  [[ $# = 7 && "$2" = -i && "$3" = PATH=* && "$4" = HOME=/tmp &&
     "$5" = /bin/bash && "$6" = -eu && "$7" = /tmp/mcs-build.sh ]] || return 27
  target="$FAKE_TRUST/update-transaction"
  [[ "@{properties[BindPaths]:-}" = "$target/candidate:/tmp/mcs-candidate" &&
     "@{properties[BindReadOnlyPaths]:-}" = "$target/build.sh:$7" ]] || return 27
  (
    export TEST_CANDIDATE="@{properties[BindPaths]%:*}" TEST_TMP="$FIXTURE/sandbox-tmp" TEST_BUILDING=1
    [ -f "$TEST_CANDIDATE/package.json" ] || exit 29
    command mkdir -- "$TEST_TMP" || exit 29
    code=$(< "@{properties[BindReadOnlyPaths]%:*}")
    # 模拟挂载，把候选目录与私有 /tmp 都限制在本用例内。
    code=@{code//\/tmp\//"$TEST_TMP/"}
    code=@{code//"$TEST_TMP/mcs-candidate"/"$TEST_CANDIDATE"}
    record '候选沙箱'
    HOME="$TEST_TMP" bash "$6" -c "$code"
  )
}
export -f record stat timeout runuser flock mkdir chmod chown sleep sync node npm systemctl curl cp tar systemd-run
`.replaceAll('@{', '${');

function exercise(
  scenario,
  { archive = false, expire = false, noStatus = false, installed = '0.18.1' } = {},
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-panel-sim-'));
  const put = (name, data) => {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, data);
  };
  const text = (name) => {
    const full = path.join(dir, name);
    return existsSync(full) ? readFileSync(full, 'utf8') : '';
  };
  try {
    put(
      'lib/panel-update.sh',
      source
        .replace('TRUSTED_LIB_DIR="/usr/local/lib/mc-commander"', 'TRUSTED_LIB_DIR="$FAKE_TRUST"')
        .replace('[ "$EUID" -eq 0 ]', ':')
        .replace('/proc/sys/kernel/random/uuid', '"$FIXTURE/uuid"')
        .replace('/proc/sys/kernel/random/boot_id', '"$FIXTURE/boot-id"')
        .replace(
          'START_TICKET=/run/mc-commander-update-start',
          'START_TICKET="$FIXTURE/start-ticket"',
        ),
    );
    put(
      'uuid',
      `${UUID}
`,
    );
    put('mocks.sh', mocks);
    put('boot-id', '合成开机标识\n');
    put('service', 'active\n100\n');
    put('app/.env', 'PORT=25566\n');
    put('app/var/data/sentinel', '数据不能被事务覆盖');
    for (const [base, version] of [
      ['app', installed],
      ['payload', '0.19.1'],
    ]) {
      put(`${base}/src/index.js`, base);
      const entry = base === 'app' ? 'app' : 'candidate';
      put(`${base}/public/index.html`, `<script type="module" src="/assets/${entry}.js"></script>`);
      if (base === 'app' || scenario !== 'asset-file-missing') {
        put(`${base}/public/assets/${entry}.js`, `console.log('${base}');`);
      }
      put(`${base}/mc-schemas/dist/index.js`, base);
      put(`${base}/package.json`, JSON.stringify({ version }));
      put(`${base}/package-lock.json`, base);
      put(`${base}/.env.example`, base);
    }
    put('app/node_modules/identity', 'old-deps');
    put('payload/src/services/panel-update.sh', '# 这个发布包不能改变受信脚本\n');
    const packaged = bashRun(['-c', 'tar -czf fixture.tar.gz -C payload .'], { cwd: dir });
    expect(packaged.status, packaged.stderr).toBe(0);
    const sha = createHash('sha256')
      .update(readFileSync(path.join(dir, 'fixture.tar.gz')))
      .digest('hex');
    put('SHA256SUMS.txt', `${sha} *mc-commander-server.tar.gz\n`);
    if (!archive) {
      put('app/.update-request', `v0.19.1\noperationId=${UUID}\nrequestedAt=42\n`);
      if (expire) utimesSync(path.join(dir, 'app/.update-request'), 10, 10);
    }
    if (noStatus) mkdirSync(path.join(dir, 'lib/update-status'));
    const env = {
      ...process.env,
      SCENARIO: scenario,
      TEST_NODE: process.execPath.replaceAll('\\', '/'),
      TEST_UUID: UUID,
      OPERATOR_UID: String(process.getuid?.() ?? 0),
      SUDO_UID: String(process.getuid?.() ?? 0),
      TEST_WINDOWS: process.platform === 'win32' ? '1' : '0',
      INVOCATION_ID: INVOCATION,
      READY_TIMEOUT: '600',
      SHA: sha,
    };
    const run = (command, invocation = INVOCATION) =>
      bashRun(
        [
          '-c',
          [
            'export FIXTURE="$(pwd -P)"',
            'export FAKE_TRUST="$FIXTURE/lib" MC_COMMANDER_DIR="$FIXTURE/app"',
            'source "$FIXTURE/mocks.sh"',
            command,
          ].join('\n'),
        ],
        { cwd: dir, env: { ...env, INVOCATION_ID: invocation } },
      );
    const initial = run(
      archive
        ? 'bash "$FAKE_TRUST/panel-update.sh" --apply-archive "$FIXTURE/fixture.tar.gz" "$SHA" v0.19.1'
        : 'bash "$FAKE_TRUST/panel-update.sh"',
    );
    const snapshot = (log = initial) => ({
      exit: log.status,
      output: log.stdout + log.stderr,
      events: text('events').trim().split('\n'),
      status: noStatus ? '' : text('lib/update-status'),
      package: text('app/package.json'),
      lock: text('app/package-lock.json'),
      deps: text('app/node_modules/identity'),
      code: text('app/src/index.js'),
      example: text('app/.env.example'),
      data: text('app/var/data/sentinel'),
      helper: text('lib/panel-update.sh'),
      queued: existsSync(path.join(dir, 'app/.update-request')),
      txn: existsSync(path.join(dir, 'lib/update-transaction')),
    });
    if (scenario === 'kill') {
      const interim = snapshot();
      put('boot-id', '另外一次开机\n');
      const blocked = run('bash "$FAKE_TRUST/panel-update.sh" --check-start');
      const other = snapshot(
        run('bash "$FAKE_TRUST/panel-update.sh" --recover-request', OTHER_INVOCATION),
      );
      const recovered = snapshot(
        run('SCENARIO=recovery bash "$FAKE_TRUST/panel-update.sh" --recover-request'),
      );
      return { interim, blocked, other, recovered };
    }
    return snapshot();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const candidateSteps = ['预解包', '候选沙箱', 'npm 双配置', 'probe'];
function candidateProgress(result) {
  return result.events.filter((event) => candidateSteps.includes(event));
}

function expectOld(result) {
  expect(result.package).toBe('{"version":"0.18.1"}');
  expect(result.lock).toBe('app');
  expect(result.deps).toBe('old-deps');
  expect(result.code).toBe('app');
  expect(result.example).toBe('app');
  expect(result.data).toBe('数据不能被事务覆盖');
}

describe('panel-update.sh 更新事务', () => {
  it('通过 bash 语法检查', () => {
    const result = bashRun(['-n', helper]);
    expect(result.status, result.stderr).toBe(0);
  });

  it('权威摘要先于请求释放，镜像不匹配时用同一摘要核验 GitHub 包', () => {
    const result = exercise('mirror-mismatch');
    expect(result.exit, result.output).toBe(0);
    expect(result.events.slice(0, 3)).toEqual(['权威摘要', '镜像包', '权威包']);
    expect(candidateProgress(result)).toEqual(candidateSteps);
    expect(result.events.indexOf('备份 node_modules')).toBeGreaterThan(
      result.events.indexOf('probe'),
    );
    expect(result.events.indexOf('stop panel')).toBeGreaterThan(
      result.events.indexOf('备份 node_modules'),
    );
    expect(result.status).toContain(`operationId=${UUID}\n`);
    expect(result.status).toContain('state=succeeded\nstage=done\n');
    expect(result.status).toContain('healthVersion=0.19.1\n');
    expect(result.deps).toBe('candidate-deps');
    expect(result.events).toContain('浏览器入口');
    expect(result.helper).toContain('recover_transaction()');
    expect(result.txn).toBe(false);
  });

  it.each([
    ['npm-fail', 3],
    ['probe-fail', 4],
    ['backup-fail', 4],
    ['asset-file-missing', 1],
  ])('%s 时不停止面板、不换在线代码', (scenario, steps) => {
    const result = exercise(scenario);
    expect(result.exit, result.output).not.toBe(0);
    expect(candidateProgress(result), result.output).toEqual(candidateSteps.slice(0, steps));
    expect(result.events).not.toContain('stop panel');
    expect(result.status).toContain('state=failed\n');
    expect(result.txn).toBe(false);
    expectOld(result);
  });

  it('stop 失败只重拉并验证旧版本，不重写在线文件', () => {
    const result = exercise('stop-fail');
    expect(result.exit, result.output).not.toBe(0);
    expect(
      result.events.filter((line) => /^(stop panel|恢复 |投放 |旧 health)/.test(line)),
    ).toEqual(['stop panel', '旧 health']);
    expect(result.status).toContain('rollbackHealthVersion=0.18.1\n');
    expectOld(result);
  });

  it.each(['partial', 'health-fail', 'health-bad-status', 'same-pid', 'asset-http-fail'])(
    '%s 后先停止候选，再恢复旧文件和健康',
    (scenario) => {
      const result = exercise(scenario);
      expect(result.exit, result.output).not.toBe(0);
      expect(result.events.filter((line) => line === 'stop panel')).toHaveLength(2);
      expect(result.events.lastIndexOf('stop panel')).toBeLessThan(
        result.events.indexOf('恢复 src'),
      );
      expect(result.events.indexOf('旧 health')).toBeGreaterThan(
        result.events.indexOf('恢复 node_modules'),
      );
      expect(result.events).not.toContain('在线文件在运行中被写入');
      expect(result.status).toContain('state=rolled_back\nstage=rollback\n');
      expect(result.status).toContain('rollbackHealthVersion=0.18.1\n');
      expectOld(result);
    },
  );

  it.each(['rollback-stop-fail', 'old-health-fail', 'old-asset-http-fail'])(
    '%s 后保留备份，不能声称已回退',
    (scenario) => {
      const result = exercise(scenario);
      expect(result.exit, result.output).not.toBe(0);
      expect(result.status).toContain('state=failed\nstage=rollback\n');
      expect(result.txn).toBe(true);
      if (scenario === 'rollback-stop-fail') {
        expect(result.events.some((line) => line.startsWith('恢复 '))).toBe(false);
        expect(result.lock).toBe('payload');
      }
    },
  );

  it('强杀后的固定事务只由同一次调用恢复，使用原 UUID', () => {
    const { interim, blocked, other, recovered } = exercise('kill');
    expect(interim.exit, interim.output).not.toBe(0);
    expect(interim.code).toBe('payload');
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('--recover');
    expect(other.txn).toBe(true);
    expect(other.events).toEqual(interim.events);
    expect(recovered.exit, recovered.output).toBe(0);
    expect(recovered.status).toContain(`operationId=${UUID}\n`);
    expect(recovered.status).toContain('state=rolled_back\n');
    expect(recovered.txn).toBe(false);
    expectOld(recovered);
  });

  it('尚未发布状态、请求过期或锁被占用时不消费请求', () => {
    for (const result of [
      exercise('status', { noStatus: true }),
      exercise('expired', { expire: true }),
      exercise('busy'),
    ]) {
      expect(result.exit, result.output).not.toBe(0);
      expect(result.queued).toBe(true);
      expect(result.events).not.toContain('权威摘要');
      expectOld(result);
    }
  });

  it.each(['0.19.1', '0.20.0'])('当前为 %s 时拒绝从浏览器重复安装或降级', (installed) => {
    const result = exercise('stale-tag', { installed });
    expect(result.exit).toBe(1);
    expect(result.output).toContain('目标版本不高于当前版本，未重启');
    expect(result.events).not.toContain('权威摘要');
    expect(result.events).not.toContain('stop panel');
    expect(result.package).toBe(JSON.stringify({ version: installed }));
    expect(result.status).toContain('state=failed\nstage=prepare\n');
    expect(result.queued).toBe(false);
  });

  it('操作者可用已校验归档回到指定版本，不下载镜像或替换受信脚本', () => {
    const result = exercise('offline', { archive: true, installed: '0.20.0' });
    expect(result.exit, result.output).toBe(0);
    expect(result.events).toContain('归档单元');
    expect(candidateProgress(result)).toEqual(candidateSteps);
    expect(result.events).not.toContain('权威摘要');
    expect(result.status).toMatch(/operationId=[0-9a-f-]{36}\n/);
    expect(result.status).toContain('state=succeeded\n');
    expect(result.helper).toContain('recover_transaction()');
  });
});
