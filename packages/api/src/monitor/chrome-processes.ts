/**
 * Reads the memory of a browser's processes from the operating system.
 *
 * This is the one source that sees a tab's whole footprint: the page's own
 * counters (`performance.memory`) report only the JavaScript heap, so a tab
 * whose renderer holds gigabytes of rendering memory looks flat from inside.
 */

export type ChromeProcessKind = 'browser' | 'renderer' | 'gpu' | 'utility' | 'other';

export interface ChromeProcess {
  pid: number;
  kind: ChromeProcessKind;
  /** Memory committed to this process alone. On POSIX, the resident set. */
  privateBytes: number;
  workingSetBytes: number;
}

/** Chromium names each child's role in `--type=`; the browser process has none. */
export function chromeProcessKind(commandLine: string): ChromeProcessKind {
  const match = /--type=([a-z-]+)/.exec(commandLine);

  if (!match) return 'browser';

  if (match[1] === 'renderer') return 'renderer';

  if (match[1] === 'gpu-process') return 'gpu';

  if (match[1] === 'utility') return 'utility';

  return 'other';
}

interface WindowsProcessRow {
  ProcessId?: number;
  CommandLine?: string | null;
  PrivatePageCount?: number | string;
  WorkingSetSize?: number | string;
}

/** Parses `Get-CimInstance Win32_Process | ConvertTo-Json`: one object, or an array. */
export function parseWindowsProcesses(json: string): ChromeProcess[] {
  const text = json.trim();

  if (text === '') return [];

  // SAFETY: every field of a row is optional and checked below before it is used.
  const parsed = JSON.parse(text) as WindowsProcessRow | WindowsProcessRow[];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const processes: ChromeProcess[] = [];

  for (const row of rows) {
    const pid = Number(row.ProcessId);
    // Despite its name, PrivatePageCount is a byte count.
    const privateBytes = Number(row.PrivatePageCount);

    if (!Number.isInteger(pid) || !Number.isFinite(privateBytes)) continue;

    processes.push({
      pid,
      kind: chromeProcessKind(row.CommandLine ?? ''),
      privateBytes,
      workingSetBytes: Number(row.WorkingSetSize) || 0,
    });
  }

  return processes;
}

/** Parses `ps -axo pid=,rss=,args=`, keeping the processes whose command names the browser. */
export function parsePsProcesses(output: string, processName: string): ChromeProcess[] {
  const processes: ChromeProcess[] = [];
  const wanted = processName.toLowerCase();

  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);

    if (!match) continue;

    const command = match[3] ?? '';
    const executable = (command.split(' --')[0] ?? '').toLowerCase();

    if (!executable.includes(wanted)) continue;

    const residentBytes = Number(match[2]) * 1024;

    processes.push({
      pid: Number(match[1]),
      kind: chromeProcessKind(command),
      privateBytes: residentBytes,
      workingSetBytes: residentBytes,
    });
  }

  return processes;
}

async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (code !== 0)
    throw new Error(`${command[0]} exited with ${code}: ${stderr.trim().slice(0, 200)}`);

  return stdout;
}

/**
 * Lists the processes of one browser.
 *
 * @param processName Executable name without extension: `chrome`, `msedge`, `chromium`.
 */
export async function listChromeProcesses(processName: string): Promise<ChromeProcess[]> {
  if (!/^[\w .-]+$/.test(processName)) throw new Error(`invalid process name "${processName}"`);

  if (process.platform === 'win32') {
    const script =
      `Get-CimInstance Win32_Process -Filter "Name='${processName}.exe'" | ` +
      'Select-Object ProcessId,CommandLine,PrivatePageCount,WorkingSetSize | ConvertTo-Json -Compress';

    return parseWindowsProcesses(
      await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script]),
    );
  }

  return parsePsProcesses(await run(['ps', '-axo', 'pid=,rss=,args=']), processName);
}
