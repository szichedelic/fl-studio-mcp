import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const run = promisify(execFile);
type Preferences = { version: number; processes: number[]; values: Record<string, string> };
export interface NativeHost {
  snapshot(): Promise<Preferences>;
  restore(snapshot: Preferences): Promise<void>;
  configureFloat(snapshot: Preferences): Promise<void>;
  render(project: string, timeoutMs: number, progress: (pid: number) => Promise<void>): Promise<number>;
}

// Fixed program and arguments. Executable selection belongs to the server operator,
// never to a tool caller or to the contents of a project or a receipt.
const settings = String.raw`
$ErrorActionPreference='Stop'
$major=[int]([Diagnostics.FileVersionInfo]::GetVersionInfo($env:FL_MCP_PROGRAM).FileMajorPart)
if($major -lt 20 -or $major -gt 99){throw 'Unsupported FL version'}
$base="Software\Image-Line\FL Studio $major\General"
$pids=@(Get-Process -Name FL64,FL -ErrorAction SilentlyContinue | Sort-Object Id | ForEach-Object {$_.Id})
$restore=$null
if ($env:FL_MCP_RESTORE) {
  $restore=$env:FL_MCP_RESTORE | ConvertFrom-Json
  if($major -ne $restore.version -or ($pids -join ',') -ne ($restore.processes -join ',')){throw 'FL process list changed. Do not restore over a different session.'}
}
$values=@{}
foreach ($sub in @('','\WAVRenderForm')){
  $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($base+$sub,($null -ne $restore))
  if(!$key){throw 'FL render preferences unavailable. Initialize WAV export in FL first.'}
  try{
    $names=if ($sub){$key.GetValueNames()}else{@('LastExportedFormats')}
    foreach ($name in $names) {
      if($name -notmatch '^[a-zA-Z0-9_]+$' -or $key.GetValueKind($name) -ne 'String'){throw 'Unrecognized export preference layout'}
      if($restore){
        $old=$restore.values.PSObject.Properties[$name]
        if($null -ne $old -and $key.GetValue($name) -cne $old.Value){$key.SetValue($name,[string]$old.Value,[Microsoft.Win32.RegistryValueKind]::String)}
      }
      $values[$name]=$key.GetValue($name)
    }
  }finally{$key.Close()}
}
@{version=$major;processes=$pids;values=$values}|ConvertTo-Json -Compress
`;
export async function windowsHost(): Promise<NativeHost> {
  const path = process.env.FL_STUDIO_EXE;
  if (process.platform !== 'win32' || !path || !isAbsolute(path))
    throw Error('Native CLI requires Windows and an absolute FL_STUDIO_EXE set by the server operator.');
  const exe = await realpath(path);
  if (!/^FL(64)?\.exe$/i.test(basename(exe)) || !(await stat(exe)).isFile())
    throw Error('Expected a trusted FL executable.');
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  async function prefs(before?: Preferences): Promise<Preferences> {
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', settings], {
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, FL_MCP_PROGRAM: exe, FL_MCP_RESTORE: before ? JSON.stringify(before) : '' },
    });
    return JSON.parse(stdout);
  }
  return {
    snapshot: () => prefs(),
    async configureFloat(before) {
      if (
        before.version !== 25 ||
        before.processes.length ||
        !['0', '1', '2'].includes(before.values.WFBox) ||
        !['0', '1'].includes(before.values.BatchBox)
      )
        throw Error('Unsupported FL 25 render profile. Choose the native GUI settings.');
      const current = await prefs();
      if (current.processes.length) throw Error('Close FL before setting a temporary render profile.');
      const values = { ...current.values, WFBox: '2', BatchBox: '0' };
      const updated = await prefs({ ...current, values });
      if (updated.values.WFBox !== values.WFBox || updated.values.BatchBox !== values.BatchBox)
        throw Error('Temporary render profile could not be verified.');
    },
    async restore(before) {
      const after = await prefs();
      const same = (s: Preferences) =>
        Object.keys(before.values).length === Object.keys(s.values).length &&
        Object.entries(before.values).every(([k, v]) => s.values[k] === v);
      if (!same(after) && !same(await prefs(before)))
        throw Error('Export settings changed. Check preference snapshot before retry.');
    },
    async render(project, timeoutMs, progress) {
      const child = spawn(exe, ['/Ewav', '/R', project], {
        cwd: dirname(exe),
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
      const exit = new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => resolve(code ?? -1));
      });
      const start = Date.now();
      try {
        while (true) {
          const result = await Promise.race([exit, delay(1500, null)]);
          if (result !== null) return result;
          await progress(child.pid!);
          if (Date.now() - start > timeoutMs)
            throw Error('Native render timed out. Check FL plug-in dialogs and driver access.');
        }
      } finally {
        // Only this newly launched process owns the expendable copy.
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.kill();
          await Promise.race([exit, delay(5000)]);
        }
      }
    },
  };
}
