import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  // Deliberately use the default child creation flags, as native CLI tools do.
  const output = execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class RelayConsoleProbe { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }'; [RelayConsoleProbe]::IsWindowVisible([RelayConsoleProbe]::GetConsoleWindow())`
  ], { encoding: 'utf8' });
  process.stdout.write(JSON.stringify({ id: request.id, result: { visible: output.trim() === 'True' } }) + '\n');
});
