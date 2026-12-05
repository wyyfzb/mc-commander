import { describe, it, expect, vi } from 'vitest';
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivateIp } from '../src/utils/url-guard.js';
// 安装侧的唯一事实源：卸载清单要与之对拍，任一侧漂移都会红
import { PAYLOAD } from '../../../tools/deploy/stage-payload.mjs';

// 只执行选定的 Bash 片段；系统服务、网络请求和包管理操作均不接触真实环境。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '../scripts/deploy-mc-commander.sh');
const script = readFileSync(SCRIPT_PATH, 'utf8');

// 文件级余量：本文件大量用例经 runBash 起真实 bash 进程（语法检查、抽函数求值、
// 执行脚本里的 awk）。进程启动开销由操作系统与 shell 实现决定，不同平台差异可达
// 一个数量级，全量并行时还会叠加 CPU 争抢——默认上限只够空载时跑完。
// 被测对象是脚本行为，不能为了压缩耗时把它换成对脚本文本的静态复述。
vi.setConfig({ testTimeout: 30_000 });

// bash 定位：Git for Windows 的 bash 常不在 PATH 上（可执行文件在 <Git 安装目录>/usr/bin/bash.exe），
// 故支持 BASH_BIN 指定绝对路径；缺省按 PATH 查找。
const BASH_BIN = process.env.BASH_BIN || 'bash';

/**
 * 运行 bash，并在**无法启动**（ENOENT 等）时抛出带指引的错误。
 * 归因约束：spawnSync 启动失败时 status=null 且 error 有值，若只断言 status===0，
 * 报错显示为「expected null to be +0」——把「本机没有 bash」误读成「脚本有语法错误」。
 * 故启动失败必须先单独归因，并把处置办法写进错误信息。
 */
function runBash(args, options = {}) {
  const result = spawnSync(BASH_BIN, args, { encoding: 'utf8', ...options });
  if (result.error) {
    throw new Error(
      `无法启动 bash（${BASH_BIN}）：${result.error.code || result.error.message}。` +
        '这是本机环境缺失，不是 deploy-mc-commander.sh 的问题。' +
        '处置：把 Git 安装目录下的 usr/bin（或 bin）加入 PATH，' +
        '或用 BASH_BIN 指定绝对路径重跑，例如：BASH_BIN=<Git 安装目录>/bin/bash.exe npm test',
    );
  }
  return result;
}

describe('deploy-mc-commander.sh 安全修复回归', () => {
  /**
   * 取 sudoers 规则正文（那行 ALL=(root) NOPASSWD:）。
   *
   * 锚点找不到时抛错而不是返回空串：空串上的 toContain / not.toMatch 永远通过，
   * 脚本形态一改断言就静默失效——曾因锚点指向已删除的变量名而假绿。
   */
  function sudoersRule() {
    const line = script.match(/^mc-commander ALL=\(root\) NOPASSWD: [^\n]+$/m)?.[0];
    expect(line, '未能定位发布的 sudoers 白名单').toBeTruthy();
    return line;
  }

  it('脚本语法检查通过（bash -n）', () => {
    const result = runBash(['-n', SCRIPT_PATH]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  describe('下载完整性', () => {
    it('移除第三方 nodesource curl|bash 引导脚本', () => {
      expect(script).not.toContain('deb.nodesource.com');
      // 不允许任何 "curl ... | bash" 形式的管道执行（注释中的用法示例除外，单独排除）
      const execPipes = script
        .split('\n')
        .filter((line) => line.includes('| bash') && !line.trim().startsWith('#'));
      expect(execPipes).toHaveLength(0);
    });

    it('摘要解析能吃两种 sha256sum 行格式（两空格 / 星号二进制前缀）', () => {
      // 直接执行脚本里的那个 awk，而不是在测试里复述一份——复述版会在脚本逻辑被改坏时依然全绿。
      // Git-bash 的 coreutils 实测输出 `*<file>` 二进制前缀，CI 的 GNU 版输出两空格，两种都要能取到
      const program = script.match(/awk -v f="\$PKG_BASENAME" '([^']+)'/)?.[1];
      expect(program).toBeTruthy();

      const runAwk = (sumsLines, assetName) => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-sums-'));
        try {
          const sumsPath = path.join(dir, 'SHA256SUMS.txt');
          writeFileSync(sumsPath, sumsLines.join('\n') + '\n');
          const r = spawnSync(
            BASH_BIN,
            ['-c', `awk -v f='${assetName}' '${program}' '${sumsPath}'`],
            {
              encoding: 'utf8',
            },
          );
          expect(r.error).toBeUndefined();
          return r.stdout.trim();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };

      const asset = 'mc-commander-server.tar.gz';
      const hash = 'a'.repeat(64);

      // 两空格（CI/GNU 形态）
      expect(runAwk([`${hash}  ${asset}`], asset)).toBe(hash);
      // 星号二进制前缀（Git-bash 实测形态）
      expect(runAwk([`${hash} *${asset}`], asset)).toBe(hash);
      // 多资产条目：只取目标那个，不被别的条目带跑
      expect(runAwk([`${'b'.repeat(64)}  other.zip`, `${hash}  ${asset}`], asset)).toBe(hash);
      // 摘要里没有目标资产：必须取不到（调用方据此 fail-closed 中止）
      expect(runAwk([`${'b'.repeat(64)}  other.zip`], asset)).toBe('');
      // 自定义 PACKAGE_URL 的文件名同样能取到
      expect(runAwk([`${hash}  custom.tar.gz`], 'custom.tar.gz')).toBe(hash);
    });

    const authority = 'https://github.com/wyyfzb/mc-commander/releases';
    const tagged = `${authority}/download/v0.19.1`;
    const mirror = 'https://gitee.com/wyyfzb/mc-commander/releases/download/v0.19.1';
    const asset = 'mc-commander-server.tar.gz';

    function simulateDownload(scenario, env = {}) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-source-'));
      try {
        const resolve = script.match(/^resolve_release\(\) \{[\s\S]*?^\}/m)?.[0];
        const download = script.match(/^download_release\(\) \{[\s\S]*?^\}/m)?.[0];
        expect(resolve).toBeTruthy();
        expect(download).toBeTruthy();
        const launch = [
          'set -euo pipefail',
          'log() { :; }',
          'warn() { printf "%s\n" "$*" >&2; }',
          'err() { warn "$*"; }',
          'sleep() { :; }',
          'curl() { printf "探测:%s\n" "${@: -1}" >> events; printf "%s" "$FAKE_REDIRECT"; }',
          'download_with_resume() {',
          '  local url="$1" out="$2"',
          '  printf "%s\n" "$url" >> events',
          '  case "$url" in',
          '    */SHA256SUMS.txt) [ "$TEST_CASE" != sums-fail ] || return 12; command cp sums "$out" ;;',
          '    https://gitee.com/*)',
          '      if [ "$TEST_CASE" = mirror-mismatch ]; then printf bad > "$out"; else printf good > "$out"; fi ;;',
          '    *) [ ! -e "$out" ] || return 81; printf good > "$out" ;;',
          '  esac',
          '}',
          'TMP_SUMS=downloaded-sums TMP_TGZ=archive ALLOW_SOURCE_FALLBACK=1 PROBE_TIMEOUT=1',
          resolve,
          download,
          'download_release',
        ].join('\n');
        const filename =
          scenario === 'sums-missing'
            ? 'other.tar.gz'
            : (env.PACKAGE_URL?.split('/').at(-1) ?? asset);
        writeFileSync(
          path.join(dir, 'sums'),
          `${createHash('sha256').update('good').digest('hex')}  ${filename}\n`,
        );
        const r = spawnSync(BASH_BIN, ['-c', launch], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            TEST_CASE: scenario,
            VERSION: 'latest',
            FAKE_REDIRECT: `${authority}/tag/v0.19.1`,
            AUTHORITY_REPO: 'wyyfzb/mc-commander',
            ASSET_NAME: asset,
            SOURCE_PREFERENCE: 'gitee',
            PACKAGE_URL: '',
            SHA256SUMS_URL: '',
            ...env,
          },
        });
        if (r.error) throw r.error;
        const events = path.join(dir, 'events');
        return {
          status: r.status,
          stderr: r.stderr,
          urls: existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : [],
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('latest 固定到权威 tag，镜像只提供经 GitHub 摘要验证的同版本 tar', () => {
      const result = simulateDownload('valid');
      expect(result.status, result.stderr).toBe(0);
      expect(result.urls).toEqual([
        `探测:${authority}/latest`,
        `${tagged}/SHA256SUMS.txt`,
        `${mirror}/${asset}`,
      ]);
    });

    it('镜像不匹配时删除该下载，再从同一 GitHub tag 取包', () => {
      const result = simulateDownload('mirror-mismatch', { VERSION: 'v0.19.1' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.urls).toEqual([
        `${tagged}/SHA256SUMS.txt`,
        `${mirror}/${asset}`,
        `${tagged}/${asset}`,
      ]);
    });

    it.each(['sums-fail', 'sums-missing'])('权威摘要 %s 时不下载 tar', (scenario) => {
      const result = simulateDownload(scenario, { VERSION: 'v0.19.1' });
      expect(result.status).not.toBe(0);
      expect(result.urls).toEqual([`${tagged}/SHA256SUMS.txt`]);
    });

    it('不能从非权威跳转识别 latest', () => {
      const result = simulateDownload('redirect', {
        FAKE_REDIRECT: 'https://example.test/tag/v0.19.1',
      });
      expect(result.status).not.toBe(0);
      expect(result.urls).toEqual(Array(3).fill(`探测:${authority}/latest`));
      expect(result.stderr).toContain('sudo VERSION=vX.Y.Z bash');
    });

    it('自定义包须显式指定摘要，且不给它自动换源', () => {
      const packageUrl = 'https://example.test/custom.tar.gz';
      const sums = 'https://example.test/SHA256SUMS.txt';
      const missing = simulateDownload('custom', { PACKAGE_URL: packageUrl });
      expect(missing.status).not.toBe(0);
      expect(missing.urls).toEqual([]);
      const result = simulateDownload('custom', { PACKAGE_URL: packageUrl, SHA256SUMS_URL: sums });
      expect(result.status, result.stderr).toBe(0);
      expect(result.urls).toEqual([sums, packageUrl]);
    });

    it('下载带停滞中止与续传，版本默认 latest', () => {
      expect(script).toContain('download_with_resume()');
      expect(script).toMatch(/--speed-limit 1024 --speed-time 60/);
      expect(script).toContain('-C -');
      expect(script).toContain('VERSION="${VERSION:-${BRANCH:-latest}}"');
    });
  });

  /* 装包函数恒返回 0 时，调用点的 `|| warn ...` 与 JAVA25_MISSING=1 全是死代码：
     Java 25 装不上用户得不到任何提示，部署 MC 26.x 实例起不来还找不到原因。 */
  describe('装包失败必须能被调用点看见', () => {
    const fnSrc = script.match(/install_pkg_recorded\(\) \{[\s\S]*?\n\}/);
    if (!fnSrc) throw new Error('未能在部署脚本中定位 install_pkg_recorded');
    const pkgSrc = script.match(/pkg_installed\(\) \{[\s\S]*?\n\}/);
    if (!pkgSrc) throw new Error('未能在部署脚本中定位 pkg_installed');

    /** 用桩跑一遍装包：FAKE_RC 控制 install_pkg 的退出码 */
    function runRecorded(rc) {
      const staging = path.join(mkdtempSync(path.join(os.tmpdir(), 'mcs-pkg-')), 'staging');
      const r = spawnSync(
        BASH_BIN,
        ['-c', 'eval "$FN"\ninstall_pkg_recorded nodejs; echo "RC=$?"; cat "$STAGING"'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            STAGING: staging,
            FAKE_RC: String(rc),
            FN: [
              'MANIFEST=/nonexistent/.install-manifest',
              'MANIFEST_STAGING="$STAGING"',
              'MC_COMMANDER_DIR=/nonexistent',
              'PKG_MANAGER=apt',
              'record_change() { printf "%s\t%s\n" "$1" "$2" >> "$MANIFEST_STAGING"; }',
              'install_pkg() { return "$FAKE_RC"; }',
              pkgSrc[0],
              fnSrc[0],
              // 桩必须排在真实定义之后：同名的后定义者生效
              'pkg_installed() { return 1; }',
            ].join('\n'),
          },
        },
      );
      rmSync(path.dirname(staging), { recursive: true, force: true });
      return r.stdout;
    }

    it('装包成功：返回 0 且清单记 pkg-installed', () => {
      const out = runRecorded(0);
      expect(out).toContain('RC=0');
      expect(out).toContain('pkg-installed\tnodejs');
    });

    it('装包失败：返回非 0 且清单记 pkg-failed（不冒充已装）', () => {
      const out = runRecorded(100);
      expect(out).toContain('RC=100');
      expect(out).toContain('pkg-failed\tnodejs');
      expect(out).not.toContain('pkg-installed');
    });

    it('失败经 || 分叉能置位 JAVA25_MISSING（否则该告警是死代码）', () => {
      const r = spawnSync(
        BASH_BIN,
        [
          '-c',
          'eval "$FN"\ninstall_pkg_recorded java-25 || JAVA25_MISSING=1; echo "MISSING=${JAVA25_MISSING:-0}"',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            FAKE_RC: '100',
            FN: [
              'MANIFEST=/nonexistent/.install-manifest',
              'MANIFEST_STAGING=/tmp/mcs-pkg-unused',
              'MC_COMMANDER_DIR=/nonexistent',
              'PKG_MANAGER=apt',
              'record_change() { :; }',
              'install_pkg() { return "$FAKE_RC"; }',
              pkgSrc[0],
              fnSrc[0],
              'pkg_installed() { return 1; }',
            ].join('\n'),
          },
        },
      );
      expect(r.stdout).toContain('MISSING=1');
    });

    it('预装判定跟着包管理器走：Alpine 不能用 dpkg/rpm 探测', () => {
      // Alpine 上 dpkg/rpm 不存在，恒假会把每个包都记成「本项目装的」，
      // 卸载时 apk del 把用户原本就有的 openjdk/nodejs 一起删掉
      expect(pkgSrc[0]).toContain('apk info -e');
      expect(pkgSrc[0]).toContain('dpkg -s');
      expect(pkgSrc[0]).toContain('rpm -q');
      // apk 也要更新索引，否则全新 Alpine 上 apk add 报 package not found
      expect(script).toMatch(/apk\) apk update/);
    });
  });

  describe('Node.js 安装不执行未校验引导脚本', () => {
    it('不用发行版源装 Node.js：其补丁线落后于安全发布', () => {
      // 发行版的 nodejs 包常停在整线早期版本，装上去仍是带已披露漏洞的那一版
      expect(script).not.toContain('install_pkg_recorded nodejs npm');
    });

    it('官方二进制包并校验 SHASUMS256.txt', () => {
      expect(script).toContain('SHASUMS256.txt');
      expect(script).toContain('sha256sum "$tmp_dir/$file"');
      expect(script).toContain('Node.js 二进制包 sha256 校验失败');
      // 版本默认可被 NODE_VERSION 覆盖，未指定时动态取该线最新
      expect(script).toContain('NODE_VERSION="${NODE_VERSION:-$(resolve_latest_node)}"');
      // 兜底版本必须与目标大版本同线：跨线兜底会装回一个不该用的版本
      const requiredMajor = /NODE_REQUIRED_MAJOR=(\d+)/.exec(script)[1];
      expect(script).toContain(`NODE_FALLBACK_VERSION="v${requiredMajor}.`);
    });

    it('版本判据看补丁线，不只看主版本', () => {
      // 只比主版本会放过整线早期的版本（那些含有已披露漏洞）
      expect(script).toMatch(/version_lt\(\)/);
      expect(script).toContain('NODE_VERSION="${NODE_VERSION:-$(resolve_latest_node)}"');
      expect(script).toMatch(/version_lt "\$final" "\$NODE_VERSION"/);
    });

    it('升级只改自己建的软链，别人装的 node 不覆盖', () => {
      expect(script).toMatch(/\/opt\/node-v\*\/bin\/\*/);
      expect(script).toContain('未覆盖');
    });
  });

  it('首装先预解包，再用动态账号和两份独立 npm 配置验证候选，最后才写入安装目录', () => {
    const validate = script.match(/^validate_archive_paths\(\) \{[\s\S]*?^\}/m)?.[0];
    const extract = script.match(/^GZ_MAGIC=.*\n[\s\S]*?(?=\n\nfor must in )/m)?.[0];
    const prepare = script.match(/^prepare_install_candidate\(\) \{[\s\S]*?^\}/m)?.[0];
    expect(validate).toBeTruthy();
    expect(extract).toBeTruthy();
    expect(prepare).toBeTruthy();
    const call = script.indexOf('if ! prepare_install_candidate; then');
    const pending = script.indexOf('mv -T -- "$STAGING_ROOT/pending"');
    const copy = script.indexOf('cp -aT -- "$CANDIDATE_DIR/$entry"');
    expect(call).toBeGreaterThan(script.indexOf(extract));
    expect(pending).toBeGreaterThan(call);
    expect(copy).toBeGreaterThan(pending);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-install-candidate-'));
    try {
      const run = runBash(
        [
          '-euc',
          String.raw`
export TEST_TMP="$PWD/sandbox-tmp" CANDIDATE_DIR="$PWD/candidate"
STAGING_ROOT="$PWD" TMP_TGZ="$PWD/fixture.tar.gz"
err() { printf '%s\n' "$*" >&2; }
mkdir payload "$CANDIDATE_DIR" "$TEST_TMP"
printf '{}' > payload/package.json
command tar -czf "$TMP_TGZ" -C payload .
tar() {
  [ "@{TEST_BUILDING:-0}" = 0 ] || return 29
  command tar "$@" || return
  if [[ " $* " = *' -xzf '* ]]; then printf '%s\n' 预解包; fi
}
npm() {
  local user='' global='' arg
  [[ "$PWD" = "$CANDIDATE_DIR" && " $* " = *' ci --omit=dev --ignore-scripts '* ]] || return 30
  for arg; do
    case "$arg" in
      --userconfig=*) user=@{arg#*=} ;;
      --globalconfig=*) global=@{arg#*=} ;;
    esac
  done
  [[ "$user" = "$TEST_TMP/"* && "$global" = "$TEST_TMP/"* ]] &&
    [ -f "$user" ] && [ -f "$global" ] && [ ! -s "$user" ] && [ ! -s "$global" ] &&
    [ ! "$user" -ef "$global" ] || return 30
  printf '%s\n' 'npm 双配置'
}
node() {
  [[ "$1" = -e && "$2" = *better-sqlite3*'insert into t values(1)'* ]] || return 31
  printf '%s\n' 'SQLite 读写探测'
}
systemd-run() {
  [ -f "$CANDIDATE_DIR/package.json" ] || return 29
  local -A properties=()
  while [[ "@{1:-}" != /usr/bin/env ]]; do
    case "@{1:-}" in
      -p) properties["@{2%%=*}"]="@{2#*=}"; shift 2 ;;
      --wait|--collect|--quiet|--pipe) shift ;;
      *) return 27 ;;
    esac
  done
  [[ "@{properties[DynamicUser]:-}" = yes && "@{properties[PrivateTmp]:-}" = yes &&
     "@{properties[BindPaths]:-}" = "$CANDIDATE_DIR:/tmp/mcs-candidate" &&
     "@{properties[WorkingDirectory]:-}" = /tmp/mcs-candidate ]] || return 27
  [[ $# = 7 && "$2" = -i && "$3" = PATH=* && "$4" = HOME=/tmp &&
     "$5" = /bin/bash && "$6" = -euc ]] || return 27
  local code="@{7//\/tmp\//"$TEST_TMP/"}"
  printf '%s\n' 候选沙箱
  (cd "$CANDIDATE_DIR" && TEST_BUILDING=1 HOME="$TEST_TMP" bash "$6" "$code")
}
export -f tar npm node
${validate}
${extract}
${prepare}
prepare_install_candidate`.replaceAll('@{', '${'),
        ],
        { cwd: dir },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim().split('\n')).toEqual([
        '预解包',
        '候选沙箱',
        'npm 双配置',
        'SQLite 读写探测',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('systemd 低权限运行', () => {
    it('面板服务不以 root 运行', () => {
      // 只判面板本体那个单元：删除执行单元必须以 root 运行才能删专用用户与系统单元，
      // 它只能由面板经 sudoers 白名单触发，权限面由白名单收窄
      // 面板单元的 User= 必须紧跟其后、且在删除执行单元定义之前
      const at = script.indexOf('cat > "$STAGING_ROOT/$PANEL_UNIT"');
      const removalAt = script.indexOf('mc-commander-removal.service <<EOF');
      const panelUnit = script.slice(at, removalAt);
      expect(panelUnit).toContain('User=mc-commander');
      expect(panelUnit).not.toContain('User=root');
    });

    it('删除执行单元以 root 运行，但 sudoers 只放行启动它', () => {
      const start = script.indexOf('mc-commander-removal.service <<EOF');
      const removalUnit = script.slice(start, start + 400);
      expect(removalUnit).toContain('User=root');
      // 白名单只给 start，不给 stop/restart 等其它能力。
      // --no-block 是参数序列的一部分：sudoers 逐参数匹配，面板调用少一个词就不放行
      const sudoBlock = sudoersRule();
      // 整词匹配：子串匹配会被 `restart` 绕过（rest-art 里含 `art` 更含 `start` 的尾巴）
      expect(sudoBlock).toMatch(
        /\/usr\/bin\/systemctl start --no-block mc-commander-removal\.service/,
      );
      // 判据只针对删除单元：stop/restart/disable 若落在它身上，面板就能绕过删除流程。
      // 停面板自身是另一条白名单项（面板以非 root 身份运行，不授权就必然停不掉）
      const removalEntries = sudoBlock;
      expect(removalEntries).not.toMatch(/systemctl (stop|restart|disable) mc-commander-removal/);
      // 面板发的命令必须与白名单里的参数序列逐字一致，否则线上永远匹配不上
      const panelRoute = readFileSync(
        path.resolve(import.meta.dirname, '../src/routes/panel.js'),
        'utf8',
      );
      expect(panelRoute).toContain("'start', '--no-block', unit");
    });

    it('白名单确实存在（锚点找不到时上面的断言不得在空串上通过）', () => {
      // sudoersRule() 取不到规则时会抛错；这条用来证明锚点本身指向真实内容
      expect(sudoersRule()).toContain('ALL=(root) NOPASSWD:');
    });

    it('停面板自身在 sudoers 白名单内，且面板调用序列逐字一致', () => {
      // 面板以 mc-commander 身份运行：不授权时 systemctl stop 要交互式认证，
      // 面板内点「停用面板」必然失败（实测退出码 1），而 API 却回成功
      const sudoersLine = sudoersRule();
      expect(sudoersLine).toContain('/usr/bin/systemctl stop mc-commander.service');
      const panelRoute = readFileSync(
        path.resolve(import.meta.dirname, '../src/routes/panel.js'),
        'utf8',
      );
      // 权限校验与真正执行必须是同一串参数，否则线上匹配不上
      expect(panelRoute).toContain("'stop', 'mc-commander.service'");
      expect(panelRoute).toContain(
        "'-n', '-l', '/usr/bin/systemctl', 'stop', 'mc-commander.service'",
      );
    });

    /* root 执行的脚本若留在面板可写目录里，面板拿到任意写文件能力就等于拿到 root */
    it('删除单元执行的是 root 独占目录里的副本，不是安装目录里那份', () => {
      expect(script).toContain('REMOVAL_LIB_DIR="/usr/local/lib/mc-commander"');
      expect(script).toMatch(
        /install -o root -g root -m 0755 \\?\s*"\$STAGING_ROOT\/panel-removal\.sh" "\$REMOVAL_SCRIPT"/,
      );
      // 单元只认副本路径：写回安装目录就退化成「面板可改 root 要跑的代码」
      const heredocStart = script.indexOf('mc-commander-removal.service <<EOF');
      // 从 heredoc 起始行之后再找结束标记：'EOF' 三个字母本身就在起始行里
      const unitBlock = script.slice(
        heredocStart,
        script.indexOf('\nEOF', heredocStart + 'mc-commander-removal.service <<EOF'.length),
      );
      expect(unitBlock).toContain('ExecStart=/bin/bash $REMOVAL_SCRIPT --purge');
      expect(unitBlock).not.toContain('$MC_COMMANDER_DIR/src/services');
    });

    it('卸载删掉全部自建单元（含更新与迁移），不留可被再次触发的 root 单元', () => {
      // 清单回滚只处理 pkg-installed / repo-file / node-symlink，systemd-unit 那条
      // 记录不会被它消费；不在卸载段显式列举就会残留——实测两个新单元留在了
      // /etc/systemd/system/ 下，而卸载已经报了「系统已无本项目残留」。
      const at = script.indexOf('停止并禁用 systemd 服务');
      expect(at).toBeGreaterThan(-1);
      const block = script.slice(at, script.indexOf('rm -rf "$REMOVAL_LIB_DIR"', at));
      for (const unit of [
        'mc-commander-removal.service',
        'mc-commander-removal-keep.service',
        'mc-commander-update.service',
        'mc-commander-migrate.service',
      ]) {
        expect(block, `卸载段漏删 ${unit}`).toContain(unit);
      }
    });

    it('卸载与自删都清掉 root 副本，不留一个可被再次触发的 root 脚本', () => {
      expect(script).toContain('rm -rf "$REMOVAL_LIB_DIR"');
      const removal = readFileSync(
        path.resolve(import.meta.dirname, '../src/services/panel-removal.sh'),
        'utf8',
      );
      expect(removal).toContain('rm -rf /usr/local/lib/mc-commander');
    });

    it('创建专用低权限用户并移交目录属主', () => {
      expect(script).toContain('useradd --system');
      expect(script).toContain('mc-commander');
      expect(script).toContain('chown -hR -P -- mc-commander:mc-commander');
    });

    it('安装完成后给出降权说明', () => {
      expect(script).toContain('专用低权限用户 mc-commander');
    });

    it('在 unit 覆盖前拒绝另一安装', () => {
      const match = script.indexOf('EXISTING_DIR" != "$MC_COMMANDER_DIR"');
      const writeAt = script.indexOf('cat > "$STAGING_ROOT/$PANEL_UNIT" <<EOF');
      expect(match).toBeGreaterThan(0);
      expect(match).toBeLessThan(writeAt);
      expect(script.slice(match, match + 220)).toContain('exit 1');
    });
  });

  describe('NODE_ENV 门控确定化', () => {
    it('systemd unit 设置 Environment=NODE_ENV=production', () => {
      expect(script).toContain('Environment=NODE_ENV=production');
    });
  });

  it('校验 gzip 魔术字节与候选结构', () => {
    expect(script).toContain('GZ_MAGIC');
    expect(script).toContain('1f8b');
    expect(script).toContain('候选代码不完整');
  });

  describe('SETUP_TOKEN 首访设密所有权证明', () => {
    it('首次部署生成一次性 SETUP_TOKEN（openssl rand -hex 32）并写入 .env', () => {
      expect(script).toContain('SETUP_TOKEN=$(openssl rand -hex 32)');
      expect(script).toContain('SETUP_TOKEN=$SETUP_TOKEN');
    });

    it('部署完成输出展示 SETUP_TOKEN，并说明它是首访设密要粘的那串', () => {
      // 横幅里 token 独占一行原样输出（64 位 hex，塞不进带右边框的一行）
      expect(script).toContain('echo "    $SETUP_TOKEN"');
      expect(script).toContain('首次进入要设管理员密码');
      expect(script).toContain('粘到设密页');
    });

    it('令牌仅在本次生成时展示（更新部署不重复暴露一次性凭据）', () => {
      // 更新分支不读取/不生成 SETUP_TOKEN（仅首启 .env 创建时生成），banner 有值才打印
      expect(script).toContain('SETUP_TOKEN=""');
      expect(script).toMatch(/if \[ -n "\$SETUP_TOKEN" \]; then/);
    });
  });

  describe('重装补齐 .env 缺失键', () => {
    // 老 .env 缺 HOST 时面板只监听 127.0.0.1：用户重装后「看起来装好了」却打不开，
    // 比直接报错更难查。补齐只写缺失的键，已有值一律不动。
    const backfill = script.slice(
      script.indexOf('ENV_ADDED=""'),
      script.indexOf('log "已补齐 .env'),
    );

    it('补齐函数只在键缺失时追加', () => {
      expect(backfill).toContain('grep -qE "^[[:space:]]*${key}=" .env');
      expect(backfill).toContain('printf \'%s=%s\\n\' "$key" "$value" >> .env');
    });

    it('覆盖会决定面板能否被远程访问的键', () => {
      expect(backfill).toContain('env_backfill HOST 0.0.0.0');
      expect(backfill).toContain('env_backfill PORT 25566');
      expect(backfill).toContain('env_backfill SERVERS_DIR ./var/servers');
      expect(backfill).toContain('env_backfill DATA_DIR ./var/data');
      expect(backfill).toContain('env_backfill BACKUPS_DIR ./var/backups');
    });

    it('补齐发生在「.env 已存在」分支内，不覆盖首次生成', () => {
      const firstBranch = script.slice(
        script.indexOf('if [ ! -f .env ]'),
        script.indexOf('else\n  log ".env 已存在'),
      );
      expect(firstBranch).not.toContain('env_backfill');
    });
  });

  describe('API Key 不进终端交付面', () => {
    it('部署日志不打印 Key 明文', () => {
      // 日志长期留存；Key 面板内随时可重新生成，没必要在这里出现
      expect(script).not.toMatch(/已生成 API Key: \$API_KEY/);
      expect(script).not.toMatch(/已生成 API Key: \$\{API_KEY:0:4\}/);
    });

    it('完成横幅不打印 Key，改为指路面板内生成', () => {
      // 浏览器走会话鉴权用不到它；印出来只会让用户多一个要保管的东西
      expect(script).not.toContain('echo "    $API_KEY"');
      expect(script).toContain('想接自动化工具');
      expect(script).toContain('浏览器用不到它');
    });
  });

  // 私网判定是「这个地址能不能发给玩家」的唯一判据，脚本（决定写不写进 .env、
  // 要不要告警）与服务端（决定 addressType、要不要标注「内网地址」）各持一份实现。
  // 两侧曾漂移：脚本漏了 100.64.0.0/10 等段 ⇒ 同一个 100.64.0.1 在脚本侧算「公网」、
  // 在服务端算「内网」，CGNAT 出口的用户拿不到任何警示。
  // 故此处不只断言脚本自身，而是**把 bash 真的跑起来与服务端逐段对拍**：
  // 任何一侧改段表而另一侧没跟上，这里都会红。
  describe('私网判定段表：脚本与服务端必须一致', () => {
    const fnSource = script.match(
      /PRIVATE_IPV4_RE='[^']+'\n[\s\S]*?is_private_ip\(\) \{[\s\S]*?\n\}/,
    );
    if (!fnSource) throw new Error('未能在部署脚本中定位 PRIVATE_IPV4_RE / is_private_ip');

    /** 把脚本里的判定函数原样搬到 bash 里批量求值（不执行脚本其余部分） */
    function classifyByScript(ips) {
      const result = runBash([
        '-c',
        `${fnSource[0]}\n${ips.map((ip) => `is_private_ip "${ip}" && echo private || echo public`).join('\n')}`,
      ]);
      expect(result.status).toBe(0);
      return result.stdout
        .trim()
        .split('\n')
        .map((s) => s.trim());
    }

    // 逐个地址两侧对拍：每个 IP 都要起一次 bash 跑脚本里的判定函数，几十个地址
    // 在 Git Bash 上就是几十次进程 fork，并发时会被挤过全局 15s 上限。
    it('覆盖全部保留段与边界：两侧判定逐个一致', { timeout: 60_000 }, () => {
      const ips = [
        // 各段内部 + 段外相邻地址（错一个段或边界就会在这里分叉）
        '0.0.0.0',
        '0.255.255.255',
        '1.0.0.0',
        '10.0.0.0',
        '10.255.255.255',
        '11.0.0.0',
        '100.63.255.255',
        '100.64.0.0',
        '100.64.0.1',
        '100.127.255.255',
        '100.128.0.0',
        '127.0.0.1',
        '127.255.255.255',
        '128.0.0.1',
        '169.254.0.0',
        '169.254.169.254',
        '169.255.0.0',
        '172.15.255.255',
        '172.16.0.0',
        '172.31.255.255',
        '172.32.0.0',
        '192.0.0.0',
        '192.0.0.255',
        '192.0.1.0',
        '192.0.2.0',
        '192.0.2.255',
        '192.0.3.0',
        '192.88.99.0',
        '192.88.99.255',
        '192.88.100.0',
        '192.168.0.0',
        '192.168.255.255',
        '192.169.0.0',
        '198.17.255.255',
        '198.18.0.0',
        '198.19.255.255',
        '198.20.0.0',
        '198.51.100.0',
        '198.51.100.255',
        '198.51.101.0',
        '203.0.113.0',
        '203.0.113.255',
        '203.0.114.0',
        '223.255.255.255',
        '224.0.0.0',
        '239.255.255.255',
        '240.0.0.0',
        '255.255.255.255',
        // 公网样本（真实可达地址，全部虚构/文档段以外）
        '1.2.3.4',
        '8.8.8.8',
        '93.184.216.34',
        '110.40.207.3',
      ];
      const byScript = classifyByScript(ips);
      const bad = ips.filter((ip, i) => (isPrivateIp(ip) ? 'private' : 'public') !== byScript[i]);
      expect(bad, `以下地址两侧判定不一致（服务端 vs 脚本）：${bad.join(', ')}`).toEqual([]);
    });

    it('CGNAT（100.64.0.0/10）被两侧一致判为私网——本轮修复的具体缺口', () => {
      // 修复前脚本侧返回 public，故该地址会被写进 .env 且面板不标注「内网地址」
      const byScript = classifyByScript(['100.64.0.1']);
      expect(byScript[0]).toBe('private');
      expect(isPrivateIp('100.64.0.1')).toBe(true);
    });
  });

  // 就绪判定是「这次部署成没成」的唯一出口：判错会把崩溃重启中的服务报成部署完成。
  // 这里不只断言脚本里有某段字符串——把函数原样抽出来灌响应真跑，否则逻辑写错照样全绿。
  // 每条都起 bash 跑 wait_until_ready，而该函数的等待预算被压到 1s（判据不成立的
  // 用例必须走完整条超时路径才作数）。耗时由「起进程 + 走满等待预算」决定。
  describe('就绪判定：认得出「这不是本次装的面板」', { timeout: 30_000 }, () => {
    const fnSource = script.match(/wait_until_ready\(\) \{[\s\S]*?\n\}/);
    if (!fnSource) throw new Error('未能在部署脚本中定位 wait_until_ready');

    function runReady({ body = '', curlExit = 0, svcState = 'active', publicExit = 0 } = {}) {
      const r = spawnSync(
        BASH_BIN,
        [
          '-c',
          [
            'SERVER_PORT=25566 READY_TIMEOUT=6 CANDIDATE_VERSION=0.9.0',
            'UPDATE_SCRIPT=fake-helper CANDIDATE_DIR=fake-candidate STAGING_ROOT=fake-staging',
            'curl() { printf "%s" "$FAKE_CURL_BODY"; return "$FAKE_CURL_EXIT"; }',
            'systemctl() { printf "%s\n" "$FAKE_SVC_STATE"; }',
            'bash() { [ "$2" = --probe-public ] && return "$FAKE_PUBLIC_EXIT"; }',
            'sleep() { SECONDS=99999; }',
            fnSource[0],
            'wait_until_ready; RC=$?; echo "SEEN=$SEEN_VERSION"; echo "STATE=$SERVICE_STATE"; exit "$RC"',
          ].join('\n'),
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            FAKE_CURL_BODY: body,
            FAKE_CURL_EXIT: String(curlExit),
            FAKE_SVC_STATE: svcState,
            FAKE_PUBLIC_EXIT: String(publicExit),
          },
        },
      );
      if (r.error) throw r.error;
      return { status: r.status, stdout: r.stdout };
    }

    const healthy = '{"status":"ok","data":{"status":"ok","version":"0.9.0"}}';

    it('版本、运行状态及浏览器入口都一致才就绪', () => {
      const r = runReady({ body: healthy });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('SEEN=0.9.0');
    });

    it('响应 2xx 但版本不符时不就绪', () => {
      const r = runReady({ body: healthy.replace('0.9.0', '9.9.9') });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('SEEN=9.9.9');
    });

    it('端口无人响应、缺版本或双层状态不符时不就绪', () => {
      expect(runReady({ curlExit: 7 }).status).toBe(1);
      expect(runReady({ body: '{"status":"ok"}' }).status).toBe(1);
      expect(runReady({ body: healthy.replace('"ok"', '"failed"') }).status).toBe(1);
    });

    it('服务在启动态时不能只靠响应版本就绪', () => {
      const r = runReady({ body: healthy, svcState: 'activating' });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('STATE=activating');
    });

    it('版本与运行状态正确但浏览器入口不通仍不就绪', () => {
      expect(runReady({ body: healthy, publicExit: 1 }).status).toBe(1);
    });

    it('健康探测使用有上限的连接与响应时间', () => {
      expect(fnSource[0]).toContain('--max-time');
    });

    it('就绪失败必须阻断：exit 1，且不再打印完成横幅', () => {
      // 判据不可靠也不致命，致命的是判完还往下走
      const after = script.split('if ! wait_until_ready; then')[1];
      expect(after, '就绪失败分支未找到').toBeTruthy();
      const branch = after.split('# 12.')[0];
      expect(branch).toContain('exit 1');
      expect(branch).not.toContain('部署完成');
    });

    it('失败分支只交付 SETUP_TOKEN（Key 面板内可重新生成）', () => {
      const branch = script.split('if ! wait_until_ready; then')[1].split('# 12.')[0];
      expect(branch).toContain('echo "  $SETUP_TOKEN"');
      expect(branch).not.toContain('echo "  $API_KEY"');
    });
  });

  // 失败兜底：脚本任何一步失败都要说人话。ERR trap 是这套兜底的唯一承重点，
  // 而它很容易被后续改动破坏（漏 set -o errtrace、被 err 标志挡住、日志不留存）。
  describe('失败兜底：任何一步失败都要说清卡在哪', () => {
    const trapSource = script.match(/on_error\(\) \{[\s\S]*?\n\}/);
    if (!trapSource) throw new Error('未能在部署脚本中定位 on_error');

    /** 把 log/err/trap 三者原样抽出来，在隔离环境里跑一段会失败的脚本 */
    function runWithTrap(steps) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-trap-'));
      try {
        const logFn = script.match(/^log\(\) {2}\{[\s\S]*?^\}/m);
        const errFn = script.match(/^err\(\) {2}\{[^\n]*\}/m);
        const warnFn = script.match(/^warn\(\) \{[^\n]*\}/m);
        if (!logFn || !errFn || !warnFn) throw new Error('未能在部署脚本中定位 log/err/warn');
        const prog = [
          'set -euo pipefail',
          'set -o errtrace',
          // log() 每行调一次 date；Git Bash 上那是 fork 一个 Windows 进程，
          // 250 行要 20s+。替身保持 log() 源码原样（被测的仍是真实实现），
          // 只去掉与断言无关的时钟调用
          'date() { printf "00:00:00\\n"; }',
          'LOG_LINES=()',
          'LOG_LINES_MAX=200',
          'ERR_SHOWN=0',
          logFn[0],
          warnFn[0],
          errFn[0],
          trapSource[0],
          'trap on_error ERR',
          steps,
        ].join('\n');
        const r = spawnSync(BASH_BIN, ['-c', prog], { encoding: 'utf8' });
        expect(r.error).toBeUndefined();
        return { status: r.status, stdout: r.stdout + r.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('命令失败 → 打印中断块、回放进度、保留非 0 退出码', () => {
      const r = runWithTrap('log "第一步完成"\nlog "第二步开始"\nfalse');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('安装中断');
      expect(r.stdout).toContain('第一步完成');
      expect(r.stdout).toContain('第二步开始');
    });

    it('函数内的失败同样被兜住（没有 errtrace 时函数内失败不会触发 ERR）', () => {
      const r = runWithTrap('inner() { log "函数内一步"; false; }\ninner');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('安装中断');
      expect(r.stdout).toContain('函数内一步');
    });

    it('已经用 err 给出专门解释的失败，不再叠一套通用文案', () => {
      const r = runWithTrap('err "专门的失败说明"\nexit 1');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('专门的失败说明');
      expect(r.stdout).not.toContain('安装中断');
    });

    it('正常退出不打印中断块', () => {
      const r = runWithTrap('log "全部完成"');
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain('安装中断');
    });

    it('进度回放只取最近几行，不会把整段日志重打一遍', () => {
      // 安装全程上百行；回放整段等于让用户在几百行里再找一次出错点。
      //
      // 只造 8 行而不是 250 行：这条要验的是「回放取末尾 3 条」这个窗口语义，
      // 行数超过 3 就足以判定。真实调用 250 次在 Git Bash 上要 fork 数百个进程，
      // 并发跑时必然撞 15s 上限——那时测的是宿主 fork 速度，不是回放逻辑。
      // 数组本身的长度上限（LOG_LINES_MAX）由下一条用例单独验。
      const r = runWithTrap('for ((i = 1; i <= 8; i++)); do log "第 $i 步"; done\nfalse');
      expect(r.status).toBe(1);
      const replay = r.stdout.split('最后几行进度：')[1].split('出错位置：')[0];
      const bullets = replay.split('\n').filter((l) => l.trim().startsWith('·'));
      expect(bullets).toHaveLength(3);
      expect(bullets[2]).toContain('第 8 步');
    });

    it('log() 只保留最近 LOG_LINES_MAX 行，不会无限增长', () => {
      // 长安装会打出上百行；不截断的话失败回放虽然只取末尾 3 条，数组本身仍会
      // 一直变长——长时间挂着的安装（如下载卡住后重试）能吃掉可观内存。
      // 直接观察数组而不打 200+ 行：判据是 len 与首元素，与打印开销无关。
      const r = runWithTrap(
        [
          'LOG_LINES_MAX=5',
          'for ((i = 1; i <= 12; i++)); do log "第 $i 步" >/dev/null 2>&1 || true; done',
          'echo "LEN=${#LOG_LINES[@]}"',
          'echo "FIRST=${LOG_LINES[0]}"',
          'echo "LAST=${LOG_LINES[${#LOG_LINES[@]}-1]}"',
          'false',
        ].join('\n'),
      );
      expect(r.status).toBe(1);
      // 12 条写进上限 5 的环：只留最后 5 条
      expect(r.stdout).toContain('LEN=5');
      expect(r.stdout).toContain('FIRST=第 8 步');
      expect(r.stdout).toContain('LAST=第 12 步');
    });

    it('脚本自身真的装了这套兜底：errtrace 已开、trap 已挂、err 短路在位', () => {
      // 上面的用例跑的是抽出来的函数体，接线错了它们照样全绿（已用变异验证过）。
      // 故接线本身必须单独锁：缺 errtrace 则函数内失败不触发，漏 trap 则整套失效。
      expect(script).toMatch(/^set -o errtrace$/m);
      expect(script).toMatch(/^trap on_error ERR$/m);
      expect(script).toContain('[ "$ERR_SHOWN" -eq 1 ] && return 0');
      // trap 必须在任何可能失败的步骤之前挂上：挂在文件末尾等于没挂
      expect(script.indexOf('trap on_error ERR')).toBeLessThan(
        script.indexOf('# 0. root 权限检查'),
      );
    });

    it('apt 索引更新失败只降级为警告，不中止安装', () => {
      // 已装的包不需要索引；真装不上时随后的 install 会失败并给出更准确的解释
      expect(script).toMatch(/apt-get update \|\| warn/);
      expect(script).not.toMatch(/^\s*apt\) apt-get update ;;$/m);
    });

    it('Java 25 装不上不中断安装，但完成横幅要写明影响', () => {
      expect(script).toContain('JAVA25_MISSING=1');
      expect(script).toContain('MC 26.x 及更新版本的实例将无法启动');
      // 横幅里也必须出现：装完不看日志的人只读横幅
      const banner = script.split('# 12. 输出部署信息')[1];
      expect(banner).toContain('缺少 Java 25');
    });
  });

  // 横幅是装完之后唯一的交付界面：说错一句，用户就照着错的去操作。
  describe('完成横幅：每一句都要是真的', () => {
    // 只取横幅本体（从第一条边框开始）：地址计算段在它之前，属另一件事
    const banner = script.split('# 12. 输出部署信息')[1].split('echo "╔')[1].split('常用命令：')[0];

    it('面板地址只在探测到公网地址时给出，否则让用户去控制台看', () => {
      // localhost 指向用户自己的电脑，写成「在浏览器打开这个地址」他必然打不开
      expect(script).not.toContain('PANEL_URL="http://localhost:$SERVER_PORT/"');
      expect(script).toMatch(/if \[ -n "\$\{PUBLIC_IP_DETECTED:-\}" \] && ! is_private_ip/);
      expect(banner).toContain('在浏览器里打开面板');
      expect(banner).toContain('公网 IP 在云服务器控制台 → 实例列表里看');
    });

    it('不出现「客户端」——本项目是浏览器面板，没有客户端可输入', () => {
      expect(banner).not.toContain('客户端');
      expect(banner).toContain('在浏览器里打开');
    });

    // 面板里还没有实例，游戏端口要到建实例时才分配，横幅给出的任何具体端口值都是错的
    it('横幅不交代游戏端口，也不出现任何具体端口号', () => {
      expect(banner).not.toContain('25565');
      expect(banner).not.toContain('25567');
      expect(banner).not.toContain('游戏服务器地址');
    });

    // SUB_NAV_LABELS 是设置页子导航的副本：改导航标签要同步这里
    it('横幅里的设置入口名与侧栏子导航一致', () => {
      const SUB_NAV_LABELS = ['连接与外观', '登录与密码', '通知', '推送与记录', '数据与卸载'];
      for (const m of banner.matchAll(/「([^」]+)」/g)) {
        const [navLabel] = m[1].split(' → ');
        if (!m[1].includes(' → ')) continue;
        expect(SUB_NAV_LABELS, `横幅里的「${m[1]}」入口不在设置页子导航里`).toContain(navLabel);
      }
      expect(banner).toContain('「登录与密码 → 传输加密」');
      expect(banner).toContain('「连接与外观」');
      expect(banner).toContain('「面板连接」');
    });

    it('横幅每一行的显示宽度一致（中文字符按 2 列算）', () => {
      // 宽度不齐时右边框参差，用户会以为输出被截断；中文占 2 列，按字符数算必错。
      // 变量要按运行时实际值代入：按 $SERVER_PORT 字面量算会把 13 个字符当成实际宽度
      const WIDE =
        /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;
      const width = (s) => [...s].reduce((n, c) => n + (WIDE.test(c) ? 2 : 1), 0);
      const rows = script
        .split('\n')
        .filter((l) => l.startsWith('echo "║') && !l.includes('printf'))
        .map((l) => l.slice(l.indexOf('║') + 1, l.lastIndexOf('║')))
        .map((s) =>
          s.replace(/\$SERVER_PORT/g, '25566').replace(/\$MC_COMMANDER_DIR/g, '/opt/mc-commander'),
        );
      expect(rows.length).toBeGreaterThan(10);
      const widths = [...new Set(rows.map(width))];
      expect(widths).toEqual([51]);
    });

    // printf 的 %-51s 按**字节**补齐，中文一个字 3 字节 ⇒ 用 printf 拼中文行必然错位
    it('printf 边框行的实参必须是纯 ASCII', () => {
      const bad = [];
      for (const l of script.split('\n')) {
        const m = l.match(/printf "║%-51s║\\n" "([^"]*)"/);
        if (!m) continue;
        if ([...m[1]].some((c) => c.charCodeAt(0) > 127)) bad.push(m[1]);
      }
      expect(bad).toEqual([]);
    });

    it('防火墙按实际状态说话，不把「跳过已有规则」说成「已开放」', () => {
      expect(script).toContain('FIREWALL_STATE="ufw-inactive"');
      expect(banner).toContain('本机未启用防火墙');
      // 旧的「已通过 ufw 开放端口」是把 inactive 下的 0 返回当成功
      expect(script).not.toContain('已通过 ufw 开放端口');
    });

    // 实测（腾讯云轻量）：ufw inactive 但安全组拦着，端口照样连不进来。
    // 此时说「端口未被拦截」是假话，用户会转而去怀疑面板本身。
    // 判据必须是实测可达性，不是「本机防火墙开没开」。
    it('可达性按实测结果说话，不按本机防火墙状态推断', () => {
      expect(script).toContain('REACHABLE="unknown"');
      expect(script).toContain(
        'curl -sf -o /dev/null --connect-timeout 5 --max-time 8 "$PANEL_URL"',
      );
      // 连不进来时必须明说「卡在云平台」，并给出放行位置
      expect(banner).toContain('从外面还连不进来');
      expect(banner).toContain('面板本身是好的');
      // 说「端口未被拦截」在有安全组的情况下是假话
      expect(banner).not.toContain('端口未被拦截');
    });

    it('确认可达时才说可以访问，且提示收紧来源', () => {
      expect(banner).toContain('已确认可以从外网访问');
      expect(banner).toContain('建议只放行你自己的 IP');
    });
  });

  // 横幅是装完之后唯一的交付界面：用户照着它做，所以它必须给出可执行的动作。
  describe('横幅对用户的实际可执行性', () => {
    // 只取横幅本体（第一条边框到常用命令之间）
    const banner = script.split('# 12. 输出部署信息')[1].split('echo "╔')[1].split('常用命令：')[0];

    it('探测到公网地址时第①步给的是真链接，不是 localhost', () => {
      // localhost 指向用户自己的电脑；写成「在浏览器打开这个地址」他必然打不开
      expect(script).toContain('PANEL_URL="http://$PUBLIC_IP_DETECTED:$SERVER_PORT/"');
      expect(banner).toContain('在浏览器里打开这个地址');
    });

    it('探测不到公网地址时指路控制台，不留一条打不开的链接', () => {
      expect(banner).toContain('公网 IP 在云服务器控制台 → 实例列表里看');
      expect(banner).not.toContain('localhost:25566');
    });

    it('API Key 不在终端出现，改为指路面板内生成', () => {
      // 浏览器走会话鉴权用不到它；面板内「连接与外观 → 面板连接」可随时重新生成
      expect(banner).toContain('想接自动化工具');
      expect(banner).toContain('浏览器用不到它');
      expect(script).not.toContain('echo "    $API_KEY"');
    });
  });

  describe('凭据交付：用户拿得走、丢了找得回', () => {
    // 令牌行不套边框：三击选行会把两侧 ║ 一起复制（实测 70 字符），粘进设密页必失败
    it('SETUP_TOKEN 独占行不带边框字符', () => {
      const lines = script.split('\n');
      const tokenLine = lines.find((l) => l.includes('echo "    $SETUP_TOKEN"'));
      expect(tokenLine).toBeDefined();
      expect(tokenLine).not.toContain('║');
    });

    it('横幅写明「没存下来就重跑同一条命令」', () => {
      // 重跑是低代码用户唯一会想到的找回动作；sudo 读 .env 他做不到
      expect(script).toContain('重新运行同一条安装命令即可再显示');
    });

    it('重跑时从 .env 读回未作废的令牌并再次展示', () => {
      expect(script).toMatch(/SETUP_TOKEN=\$\(sed -n 's\/\^SETUP_TOKEN=\/\/p' \.env/);
      expect(script).toContain('沿用 .env 里的 SETUP_TOKEN');
    });

    it('已设密的机器上重跑不会复活令牌', () => {
      // 设密成功时服务端删除该行，故读回只可能发生在「还没设过密」的机器上
      expect(script).not.toMatch(
        /if \[ -f \.env \]; then[\s\S]*?SETUP_TOKEN=\$\(openssl rand -hex 32\)[\s\S]*?else/,
      );
    });
  });

  // 每条都起 bash 跑 get_public_ip：失败路径要依次试完元数据与出口 IP 探测才退回网卡，
  // 耗时由「起进程 + 走满探测链」决定；覆盖率插桩后同一批 fork 更慢
  describe('服务器地址探测：先问权威源，再退猜测', { timeout: 30_000 }, () => {
    const fn = script.match(/get_public_ip\(\) \{[\s\S]*?\n\}/);
    if (!fn) throw new Error('未能在部署脚本中定位 get_public_ip');

    it('云厂商元数据排在出口探测之前', () => {
      // 元数据 public-ipv4 是入站地址；出口探测拿到的是出站地址，NAT 池下两者不等
      const body = fn[0];
      const metaAt = body.indexOf('metadata.tencentyun.com');
      const egressAt = body.indexOf('ifconfig.me');
      expect(metaAt).toBeGreaterThan(-1);
      expect(egressAt).toBeGreaterThan(-1);
      expect(metaAt).toBeLessThan(egressAt);
    });

    /**
     * 把 get_public_ip 原样抽出来灌假 curl 跑：
     * 只断言脚本里有 `[ -n "$ip" ]` 挡不住「把它删了照样通过」。
     */
    function runDetect({ meta = '', aliyun = '', egress = '', nic = '' } = {}) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-detect-'));
      try {
        const stub = path.join(dir, 'bin');
        mkdirSync(stub);
        // 按 URL 分派：元数据空 body 也必须退出 0（真实腾讯云就是 200 + 空）
        const curl = [
          '#!/bin/sh',
          'url=""',
          'while [ $# -gt 0 ]; do case "$1" in http*) url="$1" ;; esac; shift; done',
          'case "$url" in',
          '  *metadata.tencentyun.com*) printf "%s" "$FAKE_META" ;;',
          '  *100.100.100.200*) printf "%s" "$FAKE_ALIYUN" ;;',
          '  *) printf "%s" "$FAKE_EGRESS" ;;',
          'esac',
          // 真实 curl 在 -f 下对空响应体仍退出 0，故这里也退 0：被测的正是「空 body」
          'exit 0',
        ].join('\n');
        writeFileSync(path.join(stub, 'curl'), curl);
        writeFileSync(path.join(stub, 'hostname'), `#!/bin/sh\nprintf '%s\\n' "$FAKE_NIC"\n`);
        chmodSync(path.join(stub, 'curl'), 0o755);
        chmodSync(path.join(stub, 'hostname'), 0o755);
        // is_private_ip 与函数同源：一并抽出，避免测试里另写一份判据
        const priv = script.match(/PRIVATE_IPV4_RE='[^']+'/)[0];
        const isPriv = script.match(/is_private_ip\(\) \{[\s\S]*?\n\}/)[0];
        // pipefail 必须带上：真实脚本是 set -euo pipefail，`curl | grep | head` 的空输入
        // 靠它才会让整条管道返回非 0；缺了它测出来的行为与线上不一致
        const prog = ['set -euo pipefail', priv, isPriv, fn[0], 'get_public_ip'].join('\n');
        const r = spawnSync(BASH_BIN, ['-c', prog], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: stub + ':' + process.env.PATH,
            FAKE_META: meta,
            FAKE_ALIYUN: aliyun,
            FAKE_EGRESS: egress,
            FAKE_NIC: nic,
          },
        });
        expect(r.error).toBeUndefined();
        return r.stdout.trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('元数据返回空时继续往下找，不拿空串当结果', () => {
      // 腾讯云在「没有弹性公网 IP」时返回 200 + 空 body：只判 curl 退出码会返回空串
      const out = runDetect({ meta: '', egress: '203.0.113.9', nic: '10.0.0.5' });
      expect(out).toBe('203.0.113.9 egress');
    });

    it('元数据有值时优先采信，并标 metadata', () => {
      const out = runDetect({ meta: '198.51.100.7', egress: '203.0.113.9' });
      expect(out).toBe('198.51.100.7 metadata');
    });

    it('全部探测都失败时退回网卡地址', () => {
      // 必须用真公网地址：TEST-NET 段（203.0.113.0/24 等）本身就在私网/保留表里，会被跳过
      const out = runDetect({ nic: '1.2.3.4' });
      expect(out).toBe('1.2.3.4 nic');
    });

    it('回显带来源标记，调用方据此决定能不能写进 .env', () => {
      expect(fn[0]).toContain('echo "$ip metadata"');
      expect(fn[0]).toContain('echo "$ip egress"');
      expect(script).toContain('PUBLIC_IP_DETECTED=""');
    });
  });
  // 卸载删目录前必须先把仍在跑的实例停干净：实例是 detached 进程，面板停了它们还在写世界。
  // 直接 rm -rf 会把存档从进程底下抽走——进程不报错、文件已消失，玩家看到区块加载失败，
  // 而存档已经救不回来。故这里把函数真的跑起来，用一个真进程冒充实例进程。
  //
  // 平台前提：这组用例判定的是「按 /proc/<pid>/cmdline 认进程」，而 /proc 是 Linux
  // 专有文件系统。Windows/macOS 上被测代码走的是「读不到 /proc ⇒ 不接管」分支，
  // 于是用例断言的「已停止」永远不会出现——那不是实现坏了，是这台机器上根本没有
  // /proc。部署脚本本身也只面向 Linux（systemd / apt / ss），故按平台跳过而非改判据。
  //
  // 只跳真依赖 /proc 的那几条：同组里「没有 var/servers 就直接返回」这类分支
  // 与 /proc 无关，整组跳过会把它们一起藏掉。
  // oxlint-disable-next-line vitest/expect-expect -- 这是用例别名，不是用例本身
  const linuxIt = it.skipIf(process.platform !== 'linux');
  // 组级余量：本组要走「javac 编译 → jar 打包 → 起真 JVM → 等 1.5s → 扫 /proc」的
  // 全链路，耗时由这些真实进程决定，与断言无关。CI 共享 runner 上 JVM 冷启动可达数秒，
  // 5s 全局上限会让它随机超时且失败信息只写「Test timed out」，看不出卡在哪一步。
  describe('卸载前停止运行中的实例', { timeout: 30_000 }, () => {
    const fnSource = script.match(/stop_running_instances\(\) \{[\s\S]*?\n\}/);
    if (!fnSource) throw new Error('未能在部署脚本中定位 stop_running_instances');
    // 数据目录由 .env 决定（用户可能把它指到别的分区），抽取函数时一并带上解析器
    const dirResolverSource = script.match(/resolve_data_dir\(\) \{[\s\S]*?\n\}/);
    if (!dirResolverSource) throw new Error('未能在部署脚本中定位 resolve_data_dir');
    // 无 pidfile 的实例靠进程命令行识别，该判据也是被抽取函数的一部分
    const orphanFn = script.match(/stop_orphan_instances\(\) \{[\s\S]*?\n\}/);
    if (!orphanFn) throw new Error('未能在部署脚本中定位 stop_orphan_instances');
    const javaPidFn = script.match(/instance_java_pids\(\) \{[\s\S]*?\n\}/);
    if (!javaPidFn) throw new Error('未能在部署脚本中定位 instance_java_pids');

    /**
     * 进程是否真的还在跑。
     * 不能用 kill(pid, 0)：被测进程是本测试的直接子进程，退出后变僵尸，
     * 僵尸仍能通过 kill(pid,0) 探活 ⇒ 断言会假红。故读 /proc/<pid>/stat 的
     * 状态字段，Z 与读不到都算「已不在运行」。
     */
    function isRunning(pid) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        // 状态是 comm 之后的第一个字段；comm 可能含空格，从最后一个 ')' 之后切
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] !== 'Z';
      } catch {
        return false;
      }
    }

    /** 建一个假安装目录：var/servers/<name>/.mc-commander-pid 指向一个真在跑的进程 */
    function setupInstance(dir, pid, name = 'inst1') {
      const instDir = path.join(dir, 'var', 'servers', name);
      mkdirSync(instDir, { recursive: true });
      // 服务端按官方 --pidFile 写出的内容就是裸 pid（无 JSON 包装）
      writeFileSync(path.join(instDir, '.mc-commander-pid'), `${pid}\n`);
      return instDir;
    }

    /**
     * 起一个命令行里带 instDir 的进程，模拟 MC 实例。
     * 用 node 而非 bash/sleep：bash 对单条命令会 exec 优化、把额外参数丢掉，
     * 那样命令行里就没有实例目录，验活判定恒不命中（探针会假绿）。
     * 形态对齐真实实例：命令行里带着自己实例目录下的 jar 路径。
     */
    function spawnFakeInstance(instDir, jarName = 'server.jar') {
      // 显式监听 TERM 并退出：默认 TERM 处理在 detached 子进程里不可靠，
      // 探针会因为「信号发了但进程还在」而红，掩盖掉判定逻辑本身是对的这个事实
      const child = spawn(
        process.execPath,
        [
          '-e',
          "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 60000)",
          path.join(instDir, jarName),
        ],
        { stdio: 'ignore', detached: true },
      );
      child.unref();
      return child;
    }

    // log/warn 不在被抽取的函数体里，必须补桩：缺了它们，函数内的提示行会被
    // 「command not found」吞到 stderr，断言 stdout 就永远看不到「已停止」。
    // 函数体走环境变量传入而不是位置参数——位置参数在拼好的脚本里不会被再展开，
    // 传进去的是一行字面量，函数根本不会被定义。
    function runStop(dir) {
      return spawnSync(BASH_BIN, ['-c', 'eval "$FN_SRC"\nstop_running_instances; echo DONE'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          MC_COMMANDER_DIR: dir,
          FN_SRC:
            'log() { echo "[INFO] $*"; }\nwarn() { echo "[WARN] $*"; }\n' +
            dirResolverSource[0] +
            '\n' +
            javaPidFn[0] +
            '\n' +
            orphanFn[0] +
            '\n' +
            fnSource[0],
        },
      });
    }

    /** 跑「无 pidfile 实例」那条路径（卸载里与 pidfile 停止并列调用） */
    function runStopOrphans(dir) {
      return spawnSync(
        BASH_BIN,
        ['-c', 'eval "$FN_SRC"\nstop_orphan_instances "$DIR"; echo DONE'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            MC_COMMANDER_DIR: dir,
            DIR: path.join(dir, 'var', 'servers'),
            FN_SRC:
              'log() { echo "[INFO] $*"; }\nwarn() { echo "[WARN] $*"; }\n' +
              javaPidFn[0] +
              '\n' +
              orphanFn[0],
          },
        },
      );
    }

    linuxIt('实例在跑 → 发 TERM 并等它退出', () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-purge-'));
      try {
        const instDir = setupInstance(dir, 0);
        const child = spawnFakeInstance(instDir);
        // pid 文件写真实 pid
        writeFileSync(path.join(instDir, '.mc-commander-pid'), String(child.pid));
        const r = runStop(dir);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('停止仍在运行的实例进程');
        expect(r.stdout).toContain('DONE');
        // 进程必须真的停了。runStop 内的等待循环已保证这一点，这里只确认结果
        expect(isRunning(child.pid)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    linuxIt('pid 已被复用给别的进程（命令行不含实例目录）→ 不误杀', () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-purge-'));
      try {
        // 指向一个真实存在、但命令行与实例目录无关的进程（本进程自己）
        setupInstance(dir, process.pid);
        const r = runStop(dir);
        expect(r.status).toBe(0);
        expect(r.stdout).not.toContain('停止仍在运行的实例进程');
        expect(r.stdout).toContain('DONE');
        // 自己还活着
        expect(() => process.kill(process.pid, 0)).not.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('没有 var/servers 目录 → 直接返回，不报错', () => {
      // 不依赖 /proc：servers_dir 不存在时函数在开头就 return 0，还没走到进程判定
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-purge-'));
      try {
        const r = runStop(dir);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('DONE');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('卸载前无条件尝试停实例：不按 server.jar 计数做前置门禁', () => {
      // 面板自己生成的 jar 叫 server-<版本>.jar / forge-*.jar，按 server.jar 数会数到 0
      // 而整段跳过——实例继续写存档，userdel 也必然失败
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      expect(body).not.toMatch(/-name server\.jar/);
      expect(body).toContain('stop_running_instances');
      expect(body).toContain('stop_orphan_instances');
    });

    it('卸载只在 --purge 时停实例，非 purge 保留数据不动实例', () => {
      // 非 purge 分支删的是代码不是数据，实例还能被用户手工接管，不该被静默杀掉
      const purgeBranch = script.slice(script.indexOf('if [ "$purge" -eq 1 ]'));
      expect(purgeBranch).toContain('stop_running_instances');
    });

    /**
     * 起一个真 java 进程（命令行带 -jar <实例目录>/<jar 名>）。
     * 不能用改名过的 bash 冒充：判定读 /proc/<pid>/exe，而 bash 执行脚本时
     * exe 会指回 /usr/bin/bash，桩会假绿。
     */
    function spawnJavaInstance(instDir, jarName) {
      const jarPath = path.join(instDir, jarName);
      const work = mkdtempSync(path.join(os.tmpdir(), 'java-stub-'));
      writeFileSync(
        path.join(work, 'Main.java'),
        'public class Main { public static void main(String[] a) throws Exception { Thread.sleep(60000); } }\n',
      );
      const built = spawnSync('javac', ['-d', work, path.join(work, 'Main.java')], {
        encoding: 'utf8',
      });
      if (built.status !== 0) return null;
      writeFileSync(path.join(work, 'MANIFEST.MF'), 'Main-Class: Main\n');
      const jarred = spawnSync(
        'jar',
        ['cfm', jarPath, path.join(work, 'MANIFEST.MF'), '-C', work, 'Main.class'],
        { encoding: 'utf8' },
      );
      if (jarred.status !== 0) return null;
      const child = spawn('java', ['-jar', jarPath], { stdio: 'ignore', detached: true });
      child.unref();
      child._work = work;
      return child;
    }

    linuxIt('无 pidfile 的实例按进程命令行识别：面板自己生成的 server-<版本>.jar 也要命中', () => {
      // 面板升级后的 jar 叫 server-<mcVersion>.jar、Forge 是 forge-*.jar，
      // 按 server.jar 写死名字会一个都认不出来——实例继续写存档，userdel 必然失败
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-orphan-'));
      try {
        const instDir = path.join(dir, 'var', 'servers', 'inst1');
        mkdirSync(instDir, { recursive: true });
        // 不写 pidfile：走「按命令行识别」这条路
        const child = spawnJavaInstance(instDir, 'server-1.21.4.jar');
        if (!child) return; // 本机无 JDK：该断言依赖真 JVM，跳过而非假绿
        // 等 JVM 起来再扫，避免时序抖动
        spawnSync('sleep', ['1.5']);
        const r = runStopOrphans(dir);
        expect(r.stdout).toContain('停止无 pidfile 的实例进程');
        expect(isRunning(child.pid)).toBe(false);
        rmSync(child._work, { recursive: true, force: true });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    linuxIt('命令行里带 jar 路径但不是 java 的进程不误杀（tail/rsync 备份该目录）', () => {
      // 判据只按路径子串匹配时，备份/看日志这类进程会被一起 SIGTERM 掉
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-notjava-'));
      try {
        const instDir = path.join(dir, 'var', 'servers', 'inst1');
        mkdirSync(instDir, { recursive: true });
        const child = spawnFakeInstance(instDir, 'server-1.21.4.jar');
        const r = runStopOrphans(dir);
        expect(r.stdout).not.toContain('停止无 pidfile 的实例进程');
        expect(isRunning(child.pid)).toBe(true);
        process.kill(child.pid, 'SIGKILL');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    linuxIt('数据目录改到别处（.env 里指绝对路径）时，仍能停到那里的实例', () => {
      // 用户把实例目录换到大盘是常态；按 var/servers 硬编码会「停了个空目录」，
      // 真实实例继续写存档，随后 --purge 从底下抽走文件。
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-purge-custom-'));
      const outside = mkdtempSync(path.join(os.tmpdir(), 'mcs-servers-outside-'));
      try {
        writeFileSync(path.join(dir, '.env'), `SERVERS_DIR=${outside}\n`);
        const instDir = path.join(outside, 'inst1');
        mkdirSync(instDir, { recursive: true });
        const child = spawnFakeInstance(instDir);
        writeFileSync(path.join(instDir, '.mc-commander-pid'), String(child.pid));
        const r = runStop(dir);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('停止仍在运行的实例进程');
        expect(isRunning(child.pid)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  // 数据目录解析不依赖 /proc：它是纯字符串拼接（.env 取值 → 相对锚安装目录 / 绝对原样）。
  // 故不挂在「卸载前停止实例」那个按平台跳过的大组里——挂了就等于在非 Linux 上
  // 连这条与平台无关的判据也一起不跑了。
  describe('数据目录解析（跨平台）', () => {
    // 单独取一份：上面那个按平台跳过的大组里取的是同一个函数，但作用域不外溢
    const resolveSrc = script.match(/resolve_data_dir\(\) \{[\s\S]*?\n\}/);
    if (!resolveSrc) throw new Error('未能在部署脚本中定位 resolve_data_dir');

    it('四档都按服务端口径：绝对路径原样、相对路径锚安装目录、带引号去壳、缺省回退', () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-rdd-'));
      const run = (envLine) => {
        writeFileSync(path.join(dir, '.env'), envLine);
        const r = spawnSync(
          BASH_BIN,
          ['-c', 'eval "$FN_SRC"\nresolve_data_dir SERVERS_DIR ./var/servers'],
          {
            encoding: 'utf8',
            env: { ...process.env, MC_COMMANDER_DIR: dir, FN_SRC: resolveSrc[0] },
          },
        );
        return r.stdout.trim();
      };
      // 两侧分隔符口径不同是正常的：被测函数用 bash 拼路径（恒为 '/'），而这里用
      // path.join 造期望值（Windows 上是 '\'）。两者语义相同，比较前统一归一——
      // 否则这条断言只在 Linux 宿主上成立，测的其实是「宿主分隔符是不是 /」。
      const samePath = (actual, expected) => path.normalize(actual) === path.normalize(expected);
      try {
        // 服务端把相对路径锚定包根（安装目录），不是 cwd——两侧必须同一口径
        expect(run('SERVERS_DIR=/mnt/big/servers\n')).toBe('/mnt/big/servers');
        expect(samePath(run('SERVERS_DIR=./var/servers\n'), path.join(dir, 'var', 'servers'))).toBe(
          true,
        );
        expect(samePath(run('SERVERS_DIR=data/srv\n'), path.join(dir, 'data', 'srv'))).toBe(true);
        expect(run('SERVERS_DIR="/mnt/x/y"\n')).toBe('/mnt/x/y');
        expect(samePath(run(''), path.join(dir, 'var', 'servers'))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
  // 卸载清单必须与安装时铺下的条目一一对应：漏一项就留下几十 MB 与含凭据的 .env，
  // 而用户按「已卸载」理解。这里把清单与载荷白名单对拍，任一侧新增条目而另一侧没跟上都会红。
  describe('非 purge 卸载的删除清单完整性', () => {
    /** 从卸载分支里取出 for item in ... 的条目表 */
    function uninstallItems() {
      const m = script.match(/for item in ([^;]+); do/);
      if (!m) throw new Error('未能在部署脚本中定位卸载删除清单');
      return m[1].trim().split(/\s+/);
    }

    it('安装时铺到根目录的每一项都在删除清单里（漏一项即残留）', () => {
      const items = uninstallItems();
      // 载荷白名单是安装侧的唯一事实源：它铺什么，卸载就得删什么
      for (const entry of PAYLOAD.serverFiles) expect(items, entry).toContain(entry);
      for (const entry of PAYLOAD.serverDirs) expect(items, entry).toContain(entry);
      expect(items).toContain(PAYLOAD.schemasDirName);
      // 安装期现场生成的依赖树与 lock：不清掉就是几十 MB 残留
      expect(items).toContain('node_modules');
      expect(items).toContain('package-lock.json');
    });

    it('保留 .env 但必须提示它含凭据（不能静默留下也不提）', () => {
      const items = uninstallItems();
      // .env 刻意不删（用户可能留档），但绝不能悄悄留下
      expect(items).not.toContain('.env');
      expect(script).toContain('含 API Key 摘要');
    });

    it('三个数据目录一个都不在删除清单里（那是玩家的世界）', () => {
      const items = uninstallItems();
      for (const d of ['var', 'var/servers', 'var/data', 'var/backups']) {
        expect(items, d).not.toContain(d);
      }
    });
  });
  // 端口只有一个事实源：.env 的 PORT。用户改过端口后，就绪检查与横幅地址必须跟着变，
  // 否则「面板明明起来了」会被判成「部署未完成」——用户于是去修一个不存在的问题。
  describe('端口取自 .env 而非写死', () => {
    /** 取脚本里解析端口的片段，喂不同的 .env 看结果 */
    function resolvePort(envContent) {
      const lines = script.split('\n');
      const idx = lines.findIndex((l) => l.includes('SERVER_PORT=$(sed -n'));
      if (idx < 0) throw new Error('端口解析不是从 .env 读的');
      const snippet = lines.slice(idx, idx + 2).join('\n');
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-port-'));
      try {
        writeFileSync(path.join(dir, '.env'), envContent);
        // 片段走环境变量传入：位置参数在拼好的脚本里不会被再展开，传进去的是一行字面量
        const r = spawnSync(BASH_BIN, ['-c', 'eval "$SNIPPET"\necho "PORT=$SERVER_PORT"'], {
          encoding: 'utf8',
          env: { ...process.env, MC_COMMANDER_DIR: dir, SNIPPET: snippet },
        });
        return (r.stdout.match(/PORT=(\d+)/) || [])[1];
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('.env 里改过的端口被采信（不再判成部署未完成）', () => {
      expect(resolvePort('PORT=3000\nHOST=0.0.0.0\n')).toBe('3000');
    });

    it('.env 里没有 PORT 时退回 25566（首装与老配置都覆盖）', () => {
      expect(resolvePort('HOST=0.0.0.0\n')).toBe('25566');
    });

    it('端口解析不受注释行干扰', () => {
      expect(resolvePort('# PORT=9999\nPORT=8080\n')).toBe('8080');
    });
  });

  /* 端口被占时 node 以 EADDRINUSE 退出，systemd 每 3 秒重试，就绪检查空等满 30 秒
     才报「未就绪」——用户去修一个不存在的面板问题。起服务前必须先把真因说出来。

     平台前提：判据是 `ss -ltnp` 的真实输出，ss 是 iproute2 的命令、Linux 专有。
     只跳真正需要 ss 的两条；「端口空闲 → 放行」走的是 `command -v ss` 失败即
     return 0 的早退分支，没有 iproute2 也能验——那正是非 Linux 的真实路径。 */
  // 组级余量：「端口被占」那条会走满脚本里的等待循环（PORT_FREE_WAIT 次 sleep 1），
  // 再叠一次真实 ss 调用，本身就近 3s；共享 runner 上并发一挤就顶到 5s 全局上限。
  describe('起服务前预检端口', { timeout: 30_000 }, () => {
    const fnSource = script.match(/check_port_free\(\) \{[\s\S]*?\n\}/);
    if (!fnSource) throw new Error('未能在部署脚本中定位 check_port_free');

    /** 在真监听端口上跑一遍预检（不依赖 mock：判据就是 ss 的真实输出） */
    function runCheck(port) {
      return spawnSync(BASH_BIN, ['-c', 'eval "$FN_SRC"\ncheck_port_free "$PORT"'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PORT: String(port),
          PORT_FREE_WAIT: '2',
          FN_SRC: 'err() { echo "[ERR] $*" >&2; }\n' + fnSource[0],
        },
      });
    }

    it('端口空闲 → 放行', () => {
      const r = runCheck(59997);
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
    });

    linuxIt('端口被占 → 拦下并报出占用进程与处置办法', async () => {
      const { createServer } = await import('node:net');
      const srv = createServer();
      await new Promise((res) => srv.listen(59996, '0.0.0.0', res));
      try {
        const r = runCheck(59996);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain('已被占用');
        // 只说「被占」不够：用户要知道停谁、下一步做什么
        expect(r.stderr).toContain('PID');
        expect(r.stderr).toContain('systemctl stop mc-commander');
      } finally {
        await new Promise((res) => srv.close(res));
      }
    });

    it('首装端口预检在启动之前，已有安装的归档交给更新事务', () => {
      const handoff = script.indexOf('"$UPDATE_SCRIPT" --apply-archive');
      const check = script.indexOf('check_port_free "$SERVER_PORT"');
      const start = script.indexOf('bash "$UPDATE_SCRIPT" --start-install', check);
      expect(handoff).toBeGreaterThan(-1);
      expect(check).toBeGreaterThan(handoff);
      expect(start).toBeGreaterThan(check);
    });
  });
  /* sudoers 的 command 参数禁止通配符：实测整份文件会因
     `wildcards are not allowed in command arguments` 被拒载，届时白名单里的
     停止/删除/更新/迁移一起失效——而症状是「点了没反应」，排查不到 sudoers 上。 */
  describe('sudoers 白名单', () => {
    it('只放行精确的固定单元名，无通配符或操作者权限', () => {
      const rule = sudoersRule();
      expect(rule).not.toMatch(/[*?@]/);
      expect(rule).toContain('/usr/bin/systemctl start --no-block mc-commander-update.service');
      expect(rule).not.toMatch(/--apply-archive|panel-update\.sh|mc-commander-update-archive/);
    });
  });

  /* 安装与卸载的健壮性：每条对应一个用户会真实走到、且失败后果不可逆的场景。 */
  describe('安装与卸载的健壮性', () => {
    it('非 root 直接判死并给出 sudo 出路（不降级继续跑）', () => {
      // 降级继续会在 apt-get / mkdir 处报一串 Permission denied，用户看不出该做什么
      // 锚安装侧那句独有的报错：卸载侧也有同名判断，按裸条件会定位到卸载那一段
      const at = script.lastIndexOf(
        'if [ "$(id -u)" -ne 0 ]',
        script.indexOf('需要 root 权限：安装要写'),
      );
      expect(at).toBeGreaterThan(-1);
      const body = script.slice(at, script.indexOf('\nfi\n', at) + 4);
      expect(body).toContain('exit 1');
      expect(body).toContain('sudo bash');
      // 降级开关已随判死一并移除
      expect(script).not.toContain('SKIP_SYSTEMD');
    });

    it('安装与卸载校验系统路径后才写入安装目录', () => {
      const at = script.indexOf('\nvalidate_install_dir\n');
      const firstMkdir = script.indexOf('mkdir -p "$MC_COMMANDER_DIR"');
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(firstMkdir);
      const fn = script.match(/^validate_install_dir\(\) \{[\s\S]*?^\}/m)?.[0];
      expect(fn).toContain('realpath -m --');
      expect(fn).toContain('安装目录的上级必须由 root 管理');
    });

    it('卸载清理 /tmp 下运行期目录，且路径跟着 TMPDIR', () => {
      const at = script.indexOf('tmp_root="${TMPDIR:-/tmp}"');
      expect(at).toBeGreaterThan(-1);
      const body = script.slice(at, at + 700);
      expect(body).toContain('mc-commander-logs');
      expect(body).toContain('mc-commander-uploads');
    });

    it('卸载处理 pm2 与 nohup 两种托管方式', () => {
      expect(script).toContain('pm2 describe mc-commander');
      expect(script).toContain('pm2 delete mc-commander');
      expect(script).toContain('$MC_COMMANDER_DIR/src/index.js');
    });
  });

  describe('共享维护锁', () => {
    const nodeHelper = readFileSync(
      path.resolve(__dirname, '../src/services/panel-node-upgrade.sh'),
      'utf8',
    );
    const updateHelper = readFileSync(
      path.resolve(__dirname, '../src/services/panel-update.sh'),
      'utf8',
    );

    function runNodeGate(scenario) {
      const panelOpen = updateHelper.match(/^exec 9[^\n]*\/update\.lock[^\n]*$/m)?.[0];
      const panelLock = updateHelper.match(/^flock -n 9 \|\| fail [^\n]+$/m)?.[0];
      const panelUnit = updateHelper.match(/^PANEL=(\S+)$/m)?.[1];
      const preflightEnd = nodeHelper.indexOf('\nTARGET=');
      const restart = nodeHelper.match(/^systemctl restart [^\n]+$/m)?.[0];
      if (!panelOpen || !panelLock || !panelUnit || preflightEnd < 0 || !restart) {
        throw new Error('未能定位共享锁或 Node 重启片段');
      }
      const preflight = nodeHelper
        .slice(0, preflightEnd)
        .replace('/usr/local/lib/mc-commander', '$PWD/trusted')
        .replace('/usr/local/bin', '$PWD/bin');
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-node-lock-'));
      try {
        const run = runBash(
          [
            '-c',
            [
              'set -uo pipefail',
              'TRUSTED_LIB_DIR="$PWD/trusted" MC_COMMANDER_DIR="$PWD/panel"',
              'mkdir trusted panel bin',
              'printf "%s\\n" "readonly MCS_UPDATE_CAPABILITIES=boot-gate-and-public-v1" > trusted/panel-update.sh',
              'case "$1" in',
              '  install-pending) : > trusted/install-pending ;;',
              '  update-transaction) mkdir trusted/update-transaction ;;',
              '  no-helper) rm trusted/panel-update.sh ;;',
              'esac',
              'fail() { exit 80; }',
              'stat() { [ "${@: -1}" = "$PWD/trusted" ] && printf "%s\\n" 0:755; }',
              'event() { printf "%s\\n" "$*" >> events; }',
              'flock() {',
              '  [[ "$*" = "-n 9" && "$TRUSTED_LIB_DIR/update.lock" -ef /dev/fd/9 ]] || { event wrong-lock; return 81; }',
              '  if [ -e held ]; then event busy; return 1; fi',
              '  : > held; event locked',
              '}',
              'node() { event node; printf "%s\\n" v24.16.0; }',
              'curl() { event "curl ${@: -1}"; }',
              'mkdir() { event mkdir; }',
              'systemctl() {',
              '  case "$*" in',
              `    "show -p WorkingDirectory --value ${panelUnit}") printf '%s\\n' "$MC_COMMANDER_DIR" ;;`,
              `    "show -p ExecStartPre --value ${panelUnit}")`,
              '      [ "$SCENARIO" = no-guard ] || printf "+/bin/bash %s/panel-update.sh --check-start\\n" "$TRUSTED_LIB_DIR" ;;',
              '    "show -p ExecStopPost --value mc-commander-update.service")',
              '      [ "$SCENARIO" = no-recover ] || printf "/bin/bash %s/panel-update.sh --recover-request\\n" "$TRUSTED_LIB_DIR" ;;',
              '    *)',
              '      if [ -e held ] && [ "$TRUSTED_LIB_DIR/update.lock" -ef /dev/fd/9 ]; then event "$*";',
              '      else event "未持锁：$*"; return 82; fi ;;',
              '  esac',
              '}',
              'SCENARIO="$1"',
              'if [ "$SCENARIO" = locked ]; then',
              panelOpen,
              panelLock,
              'fi',
              '(',
              preflight,
              restart,
              'start_panel',
              ') 9>&-',
            ].join('\n'),
            'mcs-node-lock',
            scenario,
          ],
          { cwd: dir, timeout: 15_000 },
        );
        const events = path.join(dir, 'events');
        return {
          ...run,
          events: existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : [],
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('代码更新持有同一锁时，Node 不检查版本、不下载、不触碰目录或单元', () => {
      const run = runNodeGate('locked');
      expect(run.status, run.stderr).toBe(1);
      expect(run.events).toEqual(['locked', 'busy']);
    });

    it.each(['install-pending', 'update-transaction', 'no-helper', 'no-guard', 'no-recover'])(
      'Node 取得锁但 %s 时拒绝检查运行环境',
      (scenario) => {
        const run = runNodeGate(scenario);
        expect(run.status, run.stderr).toBe(1);
        expect(run.events).toEqual(['locked']);
      },
    );

    it('Node 持锁时才能重启代码更新使用的同一面板单元', () => {
      const run = runNodeGate('ready');
      expect(run.status, run.stderr).toBe(0);
      expect(run.events).toEqual([
        'locked',
        'node',
        'curl https://nodejs.org/dist/index.json',
        'restart mc-commander.service',
        'reset-failed mc-commander.service',
        'start mc-commander.service',
        'curl http://localhost:25566/health',
      ]);
    });
  });

  describe('公开安装器引导', () => {
    function runBootstrap(scenario) {
      const fixture = mkdtempSync(path.join(os.tmpdir(), 'mcs-bootstrap-'));
      try {
        const payload = path.join(fixture, 'bundle', 'src', 'services');
        mkdirSync(payload, { recursive: true });
        const capability = 'readonly MCS_UPDATE_CAPABILITIES=boot-gate-and-public-v1';
        const officialUpdate = `#!/bin/bash\n${scenario === 'old' ? ':' : capability}\n# 官方面板 helper\n`;
        const officialNode = '#!/bin/bash\n# 官方 Node helper\n';
        writeFileSync(path.join(payload, 'panel-update.sh'), officialUpdate);
        if (scenario !== 'missing-node') {
          writeFileSync(path.join(payload, 'panel-node-upgrade.sh'), officialNode);
        }
        const pkg = runBash(['-c', 'tar -czf authoritative.tar.gz -C bundle .'], { cwd: fixture });
        expect(pkg.status, pkg.stderr).toBe(0);
        const digest = createHash('sha256')
          .update(readFileSync(path.join(fixture, 'authoritative.tar.gz')))
          .digest('hex');
        writeFileSync(
          path.join(fixture, 'sums'),
          `${scenario === 'bad-sha' ? '0'.repeat(64) : digest}  mc-commander-server.tar.gz\n`,
        );
        const functions = [
          'resolve_release',
          'validate_archive_paths',
          'download_release',
          'stage_trusted_helpers',
          'guard_capable',
          'write_panel_guard',
          'write_update_unit',
          'write_panel_sudoers',
        ].map((name) => {
          const fn = script.match(new RegExp(String.raw`^${name}\(\) \{[\s\S]*?^\}`, 'm'))?.[0];
          if (!fn) throw new Error(`未找到 ${name}`);
          return fn;
        });
        const bootstrap = script.match(/^bootstrap_update\(\) \([\s\S]*?^\)/m)?.[0];
        if (!bootstrap) throw new Error('未找到 bootstrap_update');
        const input = String.raw`
SCENARIO="$1" VERSION=v0.19.1 AUTHORITY_REPO=wyyfzb/mc-commander ASSET_NAME=mc-commander-server.tar.gz
PACKAGE_URL=https://example.test/operator.tar.gz SHA256SUMS_URL=https://example.test/SHA256SUMS.txt
TRUSTED="$PWD/trusted" MC_COMMANDER_DIR="$PWD/online"
REMOVAL_LIB_DIR="$TRUSTED" INSTALL_PENDING="$TRUSTED/install-pending"
UPDATE_SCRIPT="$TRUSTED/panel-update.sh" NODE_UPGRADE_SCRIPT="$TRUSTED/panel-node-upgrade.sh"
PANEL_UNIT=mc-commander.service UPDATE_UNIT=mc-commander-update.service NODE_UPGRADE_UNIT=mc-commander-node.service
SYSTEMD_UNIT="$PWD/systemd/$PANEL_UNIT"
mkdir -p trusted systemd sudoers "$MC_COMMANDER_DIR/src/services"
printf '现有面板 helper\n' > "$UPDATE_SCRIPT"
printf '现有 Node helper\n' > "$NODE_UPGRADE_SCRIPT"
printf '在线面板 helper\n' > "$MC_COMMANDER_DIR/src/services/panel-update.sh"
printf '在线 Node helper\n' > "$MC_COMMANDER_DIR/src/services/panel-node-upgrade.sh"
printf '[Service]\nUser=mc-commander\n' > "$SYSTEMD_UNIT"
: > events
log() { :; }; warn() { :; }; err() { printf '%s\n' "$*" >&2; }
event() { printf '%s\n' "$*" >> events; }
locked() { [ "$TRUSTED/update.lock" -ef /dev/fd/9 ]; }
flock() { [ "$*" = '-n 9' ] && locked && event 持锁; }
sync() { locked; }
systemctl() {
  locked || return 80
  case "$*" in
    "show -p LoadState -p ActiveState $UPDATE_UNIT") printf 'LoadState=loaded\nActiveState=inactive\n' ;;
    "show -p LoadState -p ActiveState $NODE_UPGRADE_UNIT")
      if [ "$SCENARIO" = active-node ]; then printf 'LoadState=loaded\nActiveState=activating\n';
      else printf 'LoadState=loaded\nActiveState=inactive\n'; fi ;;
    daemon-reload) event 重载 ;;
    "show -p ExecStartPre --value $PANEL_UNIT") grep '^ExecStartPre=' "$SYSTEMD_UNIT" ;;
    "show -p ExecStopPost --value $UPDATE_UNIT") grep '^ExecStopPost=' "$PWD/systemd/$UPDATE_UNIT" ;;
    *) return 81 ;;
  esac
}
mv() {
  locked || return 80
  [[ "$3" = "$TRUSTED/bootstrap."* && ( "$4" = "$UPDATE_SCRIPT" || "$4" = "$NODE_UPGRADE_SCRIPT" ) ]] || return 81
  if [ "$SCENARIO" = node-publish-fail ] && [ "$4" = "$NODE_UPGRADE_SCRIPT" ]; then return 82; fi
  command mv "$@" && event "helper:@{4##*/}"
}
install_text_file() {
  locked || return 80
  [[ "$1" = "$TRUSTED/bootstrap."* && ( "$2" = "$PWD/systemd/"* || "$2" = "$PWD/sudoers/"* ) ]] || return 81
  cp -- "$1" "$2" && event "配置:@{2##*/}"
}
download_with_resume() {
  locked || return 80
  event "$1"
  case "$1" in
    https://github.com/wyyfzb/mc-commander/releases/download/v0.19.1/SHA256SUMS.txt) cp sums "$2" ;;
    https://github.com/wyyfzb/mc-commander/releases/download/v0.19.1/mc-commander-server.tar.gz) cp authoritative.tar.gz "$2" ;;
    *) return 79 ;;
  esac
}
${functions.join('\n')}
${bootstrap
  .replace('/etc/systemd/system/$UPDATE_UNIT', '$PWD/systemd/$UPDATE_UNIT')
  .replace('/etc/sudoers.d/mc-commander', '$PWD/sudoers/mc-commander')}
bootstrap_update || exit $?`.replaceAll('@{', '${');
        const run = runBash(['-eus', '--', scenario], { cwd: fixture, input, timeout: 20_000 });
        return {
          status: run.status,
          stderr: run.stderr,
          events: readFileSync(path.join(fixture, 'events'), 'utf8').trim().split('\n'),
          helpers: ['panel-update.sh', 'panel-node-upgrade.sh'].map((name) =>
            readFileSync(path.join(fixture, 'trusted', name), 'utf8'),
          ),
          official: [officialUpdate, officialNode],
        };
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    }

    const archiveStaging = [
      '持锁',
      'https://github.com/wyyfzb/mc-commander/releases/download/v0.19.1/SHA256SUMS.txt',
      'https://github.com/wyyfzb/mc-commander/releases/download/v0.19.1/mc-commander-server.tar.gz',
    ];

    it('bootstrap 持锁从同一次校验的官方归档安装两个 helper', () => {
      const result = runBootstrap('ok');
      expect(result.status, result.stderr).toBe(0);
      expect(result.events).toEqual([
        ...archiveStaging,
        'helper:panel-node-upgrade.sh',
        'helper:panel-update.sh',
        '配置:mc-commander-update.service',
        '配置:mc-commander.service',
        '配置:mc-commander',
        '重载',
      ]);
      expect(result.helpers).toEqual(result.official);
    });

    it.each(['old', 'bad-sha', 'missing-node', 'active-node', 'node-publish-fail'])(
      'bootstrap 遇到 %s 时不发布 helper 或配置',
      (scenario) => {
        const result = runBootstrap(scenario);
        expect(result.status).toBe(1);
        expect(result.events).toEqual(archiveStaging);
        expect(result.helpers).toEqual(['现有面板 helper\n', '现有 Node helper\n']);
      },
    );

    it('操作者首装归档的字节必须匹配 SHA-256', () => {
      const snapshot = script.match(/^snapshot_install_archive\(\) \{[\s\S]*?^\}/m)?.[0];
      expect(snapshot).toBeTruthy();
      const fixture = mkdtempSync(path.join(os.tmpdir(), 'mcs-install-archive-'));
      try {
        writeFileSync(path.join(fixture, 'archive.tgz'), 'test-only');
        const digest = createHash('sha256').update('test-only').digest('hex');
        const check = [
          'err() { printf "%s\n" "$*" >&2; }',
          snapshot,
          'snapshot_install_archive "$(pwd -P)/archive.tgz" "$EXPECTED" snapshot.tgz',
        ].join('\n');
        function run(expected) {
          return spawnSync(BASH_BIN, ['-c', check], {
            cwd: fixture,
            encoding: 'utf8',
            env: { ...process.env, EXPECTED: expected, SUDO_UID: String(process.getuid?.() ?? 0) },
          });
        }
        expect(run(digest).status).toBe(0);
        expect(run('0'.repeat(64)).status).toBe(1);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });

    it('已有安装调用独立归档事务，不从在线目录复制 helper', () => {
      const bootstrap = script.match(/^bootstrap_update\(\) \([\s\S]*?^\)/m)?.[0];
      expect(bootstrap).toContain('flock -n 9');
      expect(bootstrap).toContain('stage_trusted_helpers');
      expect(bootstrap.indexOf('stage_trusted_helpers')).toBeLessThan(
        bootstrap.indexOf('install_text_file'),
      );
      expect(bootstrap).toContain('write_panel_guard');
      expect(bootstrap).not.toContain('$MC_COMMANDER_DIR/src');
      expect(script).toContain('"$UPDATE_SCRIPT" --apply-archive "$TMP_TGZ" "$EXPECTED_SHA256"');
    });

    it('生成的面板单元使用规范别名，首装与 bootstrap 都绑定受信启动检查和请求恢复', () => {
      const panel = script.match(
        /^ *cat > "\$STAGING_ROOT\/\$PANEL_UNIT" <<EOF\n[\s\S]*?^EOF$/m,
      )?.[0];
      expect(panel).toBeTruthy();
      const assignments = ['PANEL_UNIT', 'UPDATE_UNIT', 'REMOVAL_LIB_DIR', 'UPDATE_SCRIPT'].map(
        (key) => {
          const assignment = script.match(new RegExp(`^${key}=.+$`, 'm'))?.[0];
          expect(assignment, key).toBeTruthy();
          return assignment;
        },
      );
      const generators = ['write_panel_guard', 'write_update_unit'].map((name) => {
        const fn = script.match(new RegExp(String.raw`^${name}\(\) \{[\s\S]*?^\}`, 'm'))?.[0];
        expect(fn, name).toBeTruthy();
        return fn;
      });
      const dir = mkdtempSync(path.join(os.tmpdir(), 'mcs-units-'));
      try {
        const run = runBash(
          [
            '-euc',
            [
              ...assignments,
              'STAGING_ROOT=. SYSTEMD_UNIT=existing.service MC_COMMANDER_DIR=/opt/mc-commander',
              panel,
              ...generators,
              'write_update_unit "$UPDATE_UNIT"',
              'grep -v "^ExecStartPre=" "$PANEL_UNIT" > "$SYSTEMD_UNIT"',
              'write_panel_guard bootstrapped.service',
              'SYSTEMD_UNIT=bootstrapped.service write_panel_guard repeated.service',
            ].join('\n'),
          ],
          { cwd: dir },
        );
        expect(run.status, run.stderr).toBe(0);
        function values(unit, section, key) {
          const body = readFileSync(path.join(dir, unit), 'utf8')
            .split(/^\[/m)
            .find((block) => block.startsWith(`${section}]\n`));
          return (body ?? '')
            .split('\n')
            .filter((line) => line.startsWith(`${key}=`))
            .map((line) => line.slice(key.length + 1));
        }
        const helper = '/bin/bash /usr/local/lib/mc-commander/panel-update.sh';
        const panelUnit = 'mc-commander.service';
        const updateUnit = 'mc-commander-update.service';
        for (const unit of [panelUnit, 'bootstrapped.service', 'repeated.service']) {
          expect(values(unit, 'Install', 'Alias')).toEqual([panelUnit]);
          expect(values(unit, 'Service', 'User')).toEqual(['mc-commander']);
          expect(values(unit, 'Service', 'ExecStartPre')).toEqual([`+${helper} --check-start`]);
        }
        expect(values(updateUnit, 'Service', 'User')).toEqual(['root']);
        expect(values(updateUnit, 'Service', 'ExecStart')).toEqual([helper]);
        expect(values(updateUnit, 'Service', 'ExecStopPost')).toEqual([
          `${helper} --recover-request`,
        ]);
        expect(values(updateUnit, 'Service', 'KillMode')).toEqual(['control-group']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // 服务起不来时不能无限重试：3 秒间隔配 systemd 默认的「10 秒内 5 次」永远够不着额度，
  // 于是每 3 秒重试一次、永不进入 failed——用户既看不到「它坏了」，也等不到它自己好。
  describe('systemd 单元的重试上限', () => {
    /** 取出面板服务单元模板的正文（heredoc 之间那段） */
    function serviceUnitBody() {
      const start = script.indexOf('cat > "$STAGING_ROOT/$PANEL_UNIT" <<EOF');
      if (start < 0) throw new Error('未能定位面板服务单元模板');
      const bodyStart = script.indexOf('\n', start) + 1;
      const bodyEnd = script.indexOf('\nEOF', bodyStart);
      if (bodyEnd < 0) throw new Error('未能定位单元模板的结束标记');
      return script.slice(bodyStart, bodyEnd);
    }

    /** 单元文件里某个键落在哪个段（systemd 只认各段自己声明的键） */
    function sectionOf(body, key) {
      let section = '';
      for (const line of body.split('\n')) {
        const head = line.match(/^\[(.+)\]$/);
        if (head) section = head[1];
        if (line.startsWith(`${key}=`)) return section;
      }
      return null;
    }

    it('单元模板带 StartLimit，且间隔与次数能让失败态真的出现', () => {
      const body = serviceUnitBody();
      const interval = Number((body.match(/StartLimitIntervalSec=(\d+)/) || [])[1]);
      const burst = Number((body.match(/StartLimitBurst=(\d+)/) || [])[1]);
      const restartSec = Number((body.match(/RestartSec=(\d+)/) || [])[1]);
      expect(interval).toBeGreaterThan(0);
      expect(burst).toBeGreaterThan(0);
      // 窗口内能容纳的重试次数必须真的耗尽额度，否则限制形同虚设
      expect(Math.floor(interval / restartSec)).toBeGreaterThanOrEqual(burst);
    });

    it('StartLimit 必须写在 [Unit] 段：写进 [Service] 会被 systemd 当作未知键静默忽略', () => {
      // 实测 systemd 255：写在 [Service] 段时 `systemctl show` 回的是默认值
      // StartLimitIntervalUSec=10s，同时 journal 只有一行 Unknown key name——限流等于没设。
      // 故判据是「落在哪个段」，不是「脚本里有没有这两行」。
      const body = serviceUnitBody();
      expect(sectionOf(body, 'StartLimitIntervalSec')).toBe('Unit');
      expect(sectionOf(body, 'StartLimitBurst')).toBe('Unit');
    });
  });
  // 反代/域名部署下，脚本探测到的 IP 与用户实际访问的入口不是一回事：
  // 硬拼出来的链接必然打不开。PUBLIC_URL 让部署方给出真实入口。
  describe('横幅地址：PUBLIC_URL 优先于探测结果', () => {
    /** 取脚本里决定 PANEL_URL 的那段，喂不同环境变量看结果 */
    function resolvePanelUrl(env) {
      const lines = script.split('\n');
      const start = lines.findIndex((l) => l.startsWith('PANEL_URL=""'));
      if (start < 0) throw new Error('未能在部署脚本中定位 PANEL_URL 计算');
      const end = lines.findIndex((l, i) => i > start && l === 'fi');
      const snippet = lines.slice(start, end + 1).join('\n');
      // 私网判定是这段逻辑的依赖，必须一并注入——缺了它，私网地址会被当成公网拼进链接
      const privateFn = script.match(
        /PRIVATE_IPV4_RE='[^']+'\n[\s\S]*?is_private_ip\(\) \{[\s\S]*?\n\}/,
      );
      if (!privateFn) throw new Error('未能在部署脚本中定位 is_private_ip');
      const r = spawnSync(BASH_BIN, ['-c', 'eval "$SNIPPET"\necho "URL=$PANEL_URL"'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SNIPPET: privateFn[0] + '\n' + snippet,
          SERVER_PORT: '25566',
          ...env,
        },
      });
      return (r.stdout.match(/URL=(.*)/) || [])[1] ?? '';
    }

    it('给了 PUBLIC_URL 就用它（反代/域名部署的唯一出路）', () => {
      expect(
        resolvePanelUrl({
          PUBLIC_URL: 'https://mc.example.com',
          PUBLIC_IP_DETECTED: '203.0.113.9',
        }),
      ).toBe('https://mc.example.com/');
    });

    it('PUBLIC_URL 末尾多写斜杠不产生双斜杠', () => {
      expect(resolvePanelUrl({ PUBLIC_URL: 'https://mc.example.com/' })).toBe(
        'https://mc.example.com/',
      );
    });

    it('没给 PUBLIC_URL 时退回探测到的公网 IP', () => {
      // 必须用真公网地址：TEST-NET 段（203.0.113.0/24）本身就在私网/保留表里，会被拦下
      expect(resolvePanelUrl({ PUBLIC_IP_DETECTED: '1.2.3.4' })).toBe('http://1.2.3.4:25566/');
    });

    it('探测到的是私网地址时不拼链接（用户必然打不开）', () => {
      expect(resolvePanelUrl({ PUBLIC_IP_DETECTED: '192.168.1.10' })).toBe('');
    });
  });
  // TLS 起不来时服务端会退回纯明文（缺 openssl、证书生成失败等）。此时横幅若仍说
  // 「面板已支持加密访问」，用户会照它去装根证书，装完发现还是 http。
  // 判据必须是实测：能连上 https 才说支持。
  describe('加密访问的承诺以实测为准', () => {
    // 横幅本体（第一条边框到常用命令之间）
    const tlsBanner = script.split('本机加密访问未能启动')[0].split('# 12. 输出部署信息')[1] ?? '';

    it('横幅先探测 https 再决定说什么', () => {
      expect(script).toContain(
        'curl -skf -o /dev/null --connect-timeout 3 --max-time 6 "https://localhost:$SERVER_PORT/health"',
      );
      expect(tlsBanner).toContain('面板已支持加密访问');
      // 降级分支必须存在且说清后果与原因
      const fallback = script.split('本机加密访问未能启动')[1] ?? '';
      expect(fallback).toContain('面板其余功能不受影响');
      expect(fallback).toContain('常见原因：系统缺少 openssl 命令');
    });

    it('探测用的是本机 https，不是面板公网地址（安全组未放行时也要判得准）', () => {
      // 用 $PANEL_URL 探 https 会在安全组未放行时恒失败，把「TLS 正常」误报成「未启动」
      const httpsProbe = script.split('加密访问未能启动')[0].split('if curl -skf')[1] ?? '';
      expect(httpsProbe).toContain('localhost');
      expect(httpsProbe).not.toContain('$PANEL_URL');
    });
  });
  /* 实例是 detached 进程，不随面板服务停止：只停面板时它们继续跑、继续写存档、
     继续对外服务，且会让 userdel 必然失败。停实例必须排在停服务之前 */
  describe('卸载先停实例并如实清点数据', () => {
    it('停实例发生在停服务之前', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      const stopInstancesAt = body.indexOf('stop_running_instances');
      const stopServiceAt = body.indexOf('systemctl stop "$PANEL_UNIT"');
      expect(stopInstancesAt).toBeGreaterThan(0);
      expect(stopInstancesAt).toBeLessThan(stopServiceAt);
    });

    it('数据清单逐项数文件，不按目录存在就说「仍然保留」', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      // 空目录上说「数据仍然保留」等于告诉用户存档还在，他可能因此不去备份
      expect(body).toMatch(/find[^\n]*wc -l/);
      expect(body).toContain('已没有实例或备份数据');
    });

    it('删用户失败给出手动处置步骤', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      expect(body).toContain('ps -u mc-commander');
      expect(body).toContain('pkill -u mc-commander');
    });

    it('删用户不以「本次见到单元」为前提：上次失败后重跑必须还会尝试', () => {
      // 上一次 userdel 因实例占着该用户而失败，同时单元已被删掉。重跑时单元不存在，
      // 若删用户仍以「见到单元」为前提就永远不会再尝试，机器上留下一个删不掉的系统用户。
      // 判据：门控只能由「别的部署认领了这个用户」挡住，不能由 unit_matches 挡住。
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      // 定位真正执行 userdel 的那一行往上最近的条件行（if 开头）
      const userdelAt = body.indexOf('userdel mc-commander');
      const guardLine = body
        .slice(0, userdelAt)
        .split('\n')
        .filter((l) => l.trim().startsWith('if '))
        .pop();
      expect(guardLine).toContain('unit_owned_by_other');
      expect(guardLine).not.toContain('unit_matches');
    });

    it('安装目录归一化：尾斜杠不得让单元归属判定失效（否则静默跳过停服务/删单元/删用户）', () => {
      // unit 里的 WorkingDirectory 是当次调用写入的字面量，而卸载要与它逐字比对。
      // 不归一化时 /opt/x/ 会被判成「另一个目录」：停服务、删单元、删用户全跳过，
      // 代码却照删——服务仍 enabled 且 Restart=always，每 3 秒拉起一个没有 node_modules 的进程。
      const normAt = script.indexOf('while [ "${MC_COMMANDER_DIR}" != "/" ]');
      expect(normAt).toBeGreaterThan(-1);
      // 归一化必须发生在任何比对与路径拼接之前
      expect(normAt).toBeLessThan(script.indexOf('MANIFEST="$MC_COMMANDER_DIR/.install-manifest"'));
      expect(normAt).toBeLessThan(script.indexOf('do_uninstall() {'));

      const run = (value) =>
        spawnSync(
          BASH_BIN,
          [
            '-c',
            [
              'MC_COMMANDER_DIR="$V"',
              'MC_COMMANDER_DIR="${MC_COMMANDER_DIR:-/opt/mc-commander}"',
              'while [ "${MC_COMMANDER_DIR}" != "/" ] && [ "${MC_COMMANDER_DIR%/}" != "$MC_COMMANDER_DIR" ]; do MC_COMMANDER_DIR="${MC_COMMANDER_DIR%/}"; done',
              '[ -n "$MC_COMMANDER_DIR" ] || MC_COMMANDER_DIR="/"',
              'printf "%s" "$MC_COMMANDER_DIR"',
            ].join('\n'),
          ],
          { encoding: 'utf8', env: { ...process.env, V: value } },
        ).stdout;
      expect(run('/opt/mc-commander')).toBe('/opt/mc-commander');
      expect(run('/opt/mc-commander/')).toBe('/opt/mc-commander');
      expect(run('/opt/mc-commander///')).toBe('/opt/mc-commander');
      // 根目录不能被归一化成空串（那会让危险路径守卫的 "/" 分支失效）
      expect(run('/')).toBe('/');
      expect(run('//')).toBe('/');
    });

    it('单元指向别的安装目录时才保留用户（互不误伤）', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      expect(body).toContain('unit_owned_by_other=1');
      // 指向别的目录 ⇒ 那套部署仍认领这个全局唯一用户
      const branch = body.slice(body.indexOf('unit_dir" = "$MC_COMMANDER_DIR"'));
      expect(branch.slice(0, 400)).toContain('unit_owned_by_other=1');
    });
  });

  /* 注释里写着 systemd-run，实现却是 sudo 触发预置的一次性单元：
     照着注释排查会去找一个根本不存在的延迟单元 */
  it('删除链路三处注释与实际启动方式一致', () => {
    const files = [
      '../src/services/panel-removal.sh',
      '../src/routes/panel.js',
      '../src/routes/panel.ts',
      '../../web/src/api/panel.ts',
    ];
    for (const rel of files) {
      const abs = path.resolve(import.meta.dirname, rel);
      if (!existsSync(abs)) continue;
      expect(readFileSync(abs, 'utf8'), `${rel} 仍写着 systemd-run`).not.toContain('systemd-run');
    }
    expect(
      readFileSync(path.resolve(import.meta.dirname, '../src/routes/panel.js'), 'utf8'),
    ).toContain('--no-block');
  });

  /* 卸载在安装流程之前分派，那时 PKG_MANAGER 还没赋值：读它会让系统包一条都卸不掉，
     而脚本照常报「卸载完成」 */
  describe('卸载按命令探测包管理器', () => {
    it('系统包卸载不依赖安装阶段才赋值的 $PKG_MANAGER', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      expect(body).not.toContain('case "${PKG_MANAGER:-}"');
      expect(body).toMatch(/command -v apt-get/);
    });

    it('PKG_MANAGER 的赋值确实在 do_uninstall 之后（依赖它就是恒不执行）', () => {
      const uninstallAt = script.indexOf('do_uninstall() {');
      const assignAt = script.indexOf('PKG_MANAGER="apt"');
      expect(assignAt).toBeGreaterThan(uninstallAt);
    });
  });

  /* 安装时往 apt/yum 源目录里写 corretto 的密钥与源文件；卸载不撤，用户机器的包管理器
     会一直带着一个指向已删项目的源 */
  describe('卸载撤掉安装时写的软件源', () => {
    it('do_uninstall 里有 repo-file 分支', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      expect(body).toContain('repo-file');
      expect(body).toContain('repo_file_allowed');
    });

    it('只删软件源目录内的文件，清单被改写也删不到别处', () => {
      // 判定抽成函数后要连函数体一起看：白名单在函数里，分支里只剩调用
      expect(script).toMatch(
        /REPO_FILE_ROOTS="\$\{REPO_FILE_ROOTS:-\/etc\/apt\/sources\.list\.d \/etc\/yum\.repos\.d \/usr\/share\/keyrings\}"/,
      );
      const fnStart = script.indexOf('repo_file_allowed() {');
      const helper = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      // 上跳段必须显式拒绝：只做前缀匹配挡不住 <root>/../../etc/shadow
      expect(helper).toContain('*/../*');
    });

    it('清单在删目录之前读进内存，--purge 也能回滚', () => {
      // 清单是安装目录里的文件：--purge 的 rm -rf 会连它一起删掉。等删完再判清单存在，
      // 整段回滚就是死代码——脚本报「已无残留」，系统包与软件源却全在机器上
      const at = script.indexOf('do_uninstall() {');
      const body = script.slice(at, script.indexOf('\n}\n', at));
      const snapshot = body.indexOf('manifest_lines=$(cat "$MANIFEST")');
      const purgeRm = body.indexOf('rm -rf "$MC_COMMANDER_DIR"');
      const rollback = body.indexOf('if [ -n "$manifest_lines" ]; then');
      expect(snapshot).toBeGreaterThan(0);
      expect(snapshot).toBeLessThan(purgeRm);
      expect(rollback).toBeGreaterThan(purgeRm);
      expect(body).not.toContain('done < "$mf"');
    });

    it('防火墙值只接受端口号，清单里塞的非数字一律跳过', () => {
      const fnStart = script.indexOf('do_uninstall() {');
      const body = script.slice(fnStart, script.indexOf('\n}\n', fnStart));
      expect(body).toMatch(/\^\[0-9\]\{1,5\}\$/);
      expect(body).toMatch(/-gt 65535/);
      expect(body).toContain('忽略非法防火墙端口');
    });
  });
});
