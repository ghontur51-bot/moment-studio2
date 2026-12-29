import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import {
  DeviceConnectionState,
  DeviceStatusSummary,
  OsPrinterInfo,
  PrintJob,
  PrintMode,
  PrinterConnectionMethod,
  PrinterStatusInfo,
} from '../../../shared/types';

const execFileAsync = promisify(execFile);

const VIRTUAL_PRINTER_REGEX =
  /(microsoft print to pdf|microsoft xps|onenote|send to onenote|fax|adobe pdf|foxit.*pdf|nitro pdf|pdfcreator|cutepdf|anydesk printer|bullzip|dopdf|pdf24)/i;

const VALID_METHODS = new Set<PrinterConnectionMethod>([
  'simulated',
  'bluetooth-ble',
  'usb-driver',
]);

const VALID_PRINT_MODES = new Set<PrintMode>(['GALLERY_ONLY', 'LIVE']);

export interface PrinterConnectOptions {
  method?: PrinterConnectionMethod;
  printerName?: string;
  printMode?: PrintMode;
  copies?: number;
  bleDeviceName?: string;
  bleServiceUuid?: string;
}

export interface PrintRequest {
  sessionId: string;
  title: string;
  imagePath: string | null;
  pdfPath?: string | null;
  isA4?: boolean;
  copies: number;
  paperWidthMm: 58 | 80;
  printDensity: number;
}

export interface PrinterAdapter {
  listOsPrinters(): Promise<OsPrinterInfo[]>;
  connect(options?: PrinterConnectOptions): Promise<PrinterStatusInfo>;
  disconnect(): Promise<PrinterStatusInfo>;
  getStatus(): PrinterStatusInfo;
  print(request: PrintRequest): Promise<PrintJob>;
  testPrint(): Promise<PrintJob>;
  configure(config: {
    method?: PrinterConnectionMethod;
    paperWidthMm?: 58 | 80;
    printDensity?: number;
    copies?: number;
    printMode?: PrintMode;
  }): PrinterStatusInfo;
}

function isVirtualPrinterName(name: string): boolean {
  return VIRTUAL_PRINTER_REGEX.test(name);
}

function sortPrinters(printers: OsPrinterInfo[]): OsPrinterInfo[] {
  const seen = new Set<string>();
  const deduped: OsPrinterInfo[] = [];
  for (const p of printers) {
    const trimmed = p.name.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      ...p,
      name: trimmed,
      isVirtual: isVirtualPrinterName(trimmed),
    });
  }
  return deduped.sort((a, b) => {
    if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function selectBestOsPrinter(
  printers: OsPrinterInfo[],
  requestedName?: string
): OsPrinterInfo | null {
  if (printers.length === 0) return null;
  if (requestedName && requestedName.trim()) {
    const target = requestedName.trim().toLowerCase();
    const exact = printers.find((p) => p.name.toLowerCase() === target);
    if (exact) return exact;
  }
  return (
    printers.find((p) => !p.isVirtual && p.isDefault) ??
    printers.find((p) => !p.isVirtual) ??
    printers.find((p) => p.isDefault) ??
    printers[0]
  );
}

/**
 * Hardware Integration Notes for Future Physical Thermal Printer Support:
 * 1. Bluetooth Low Energy (BLE) Mini Thermal Printers:
 *    - Browser Web Bluetooth API (navigator.bluetooth) only works with BLE GATT printers
 *      (e.g., printers exposing ESC/POS write characteristic UUIDs such as 0xFF02 or 0xBEF8D6C9...).
 * 2. Bluetooth Classic SPP Printers (Common on mini 58mm/80mm pocket printers):
 *    - Web Bluetooth does NOT support Bluetooth Classic Serial Port Profile (SPP).
 *    - On Windows, pair the printer in Windows Bluetooth Settings to map a virtual COM port
 *      or install the vendor ESC/POS Windows spooler driver, then connect via a local Node.js
 *      serial/spooler bridge implementing this same PrinterAdapter interface.
 * 3. USB / Wi-Fi / OS Spooler Printers (Epson, HP, Canon, Brother, etc.):
 *    - Uses native Windows PrintDocument (.NET System.Drawing.Printing) on win32 and CUPS lp on
 *      macOS/Linux so A4 sheets print silently with zero dialog boxes and no third-party viewer.
 */
export class ModularPrinterService implements PrinterAdapter {
  private state: DeviceConnectionState = 'disconnected';
  private method: PrinterConnectionMethod = 'simulated';
  private deviceName = 'Thermal Printer (Not Connected)';
  private paperWidthMm: 58 | 80 = 80;
  private printDensity = 3;
  private copies = 1;
  private printMode: PrintMode = 'GALLERY_ONLY';
  private queue: PrintJob[] = [];
  private history: PrintJob[] = [];
  private message = 'Gallery-Only mode active. Connect a simulated or compatible printer to test.';
  private bleConnected = false;
  private osPrinterName: string | null = null;

  private lastDiscoveryError: string | null = null;

  public getLastDiscoveryError(): string | null {
    return this.lastDiscoveryError;
  }

  private getWindowsExe(relativePath: string, fallback: string): string {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR;
    if (sysRoot) {
      const candidate = path.join(sysRoot, relativePath);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return fallback;
  }

  private async runWindowsPowerShell(
    script: string,
    options?: { timeout?: number; env?: NodeJS.ProcessEnv }
  ): Promise<{ stdout: string; stderr: string }> {
    const psExe = this.getWindowsExe(
      path.join('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      'powershell.exe'
    );
    const wrapped = [
      '$ProgressPreference = "SilentlyContinue"',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      script,
    ].join('\n');
    const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
    return execFileAsync(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeout: options?.timeout ?? 15000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: options?.env,
      }
    );
  }

  private parseWindowsPrinterJson(stdout: string): OsPrinterInfo[] {
    const cleaned = stdout.replace(/^\uFEFF/, '').trim();
    if (!cleaned || cleaned === 'null') return [];
    const parsed: unknown = JSON.parse(cleaned);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    const printers: OsPrinterInfo[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!name) continue;
      printers.push({
        name,
        isDefault: Boolean(rec.isDefault),
        isVirtual: isVirtualPrinterName(name),
        portName: typeof rec.portName === 'string' && rec.portName ? rec.portName : undefined,
        status: typeof rec.status === 'string' && rec.status ? rec.status : undefined,
      });
    }
    return sortPrinters(printers);
  }

  private async listWindowsPrintersFromRegistry(): Promise<OsPrinterInfo[]> {
    const regExe = this.getWindowsExe(path.join('System32', 'reg.exe'), 'reg.exe');
    let defaultName: string | null = null;
    try {
      const { stdout } = await execFileAsync(
        regExe,
        ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', '/v', 'Device'],
        { timeout: 5000, windowsHide: true }
      );
      const match = /Device\s+REG_SZ\s+([^,\r\n]+)/i.exec(stdout);
      if (match && match[1].trim()) {
        defaultName = match[1].trim();
      }
    } catch {
      // No default printer key in HKCU
    }

    const printers: OsPrinterInfo[] = [];
    try {
      const { stdout } = await execFileAsync(
        regExe,
        ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices'],
        { timeout: 5000, windowsHide: true }
      );
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*(.+?)\s+REG_SZ\s+(.+)$/i.exec(line);
        if (!match) continue;
        const name = match[1].trim();
        if (!name || name.toLowerCase() === '(default)') continue;
        printers.push({
          name,
          isDefault: defaultName !== null && name.toLowerCase() === defaultName.toLowerCase(),
          isVirtual: isVirtualPrinterName(name),
        });
      }
    } catch {
      // Fall through to HKLM check
    }

    if (printers.length === 0) {
      try {
        const { stdout } = await execFileAsync(
          regExe,
          ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers'],
          { timeout: 5000, windowsHide: true }
        );
        const prefix = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers\\';
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.toLowerCase().startsWith(prefix.toLowerCase())) continue;
          const name = trimmed.slice(prefix.length).trim();
          if (!name || name.includes('\\')) continue;
          printers.push({
            name,
            isDefault: defaultName !== null && name.toLowerCase() === defaultName.toLowerCase(),
            isVirtual: isVirtualPrinterName(name),
          });
        }
      } catch {
        // Ignore if HKLM cannot be queried
      }
    }

    return sortPrinters(printers);
  }

  private async listWindowsPrinters(): Promise<OsPrinterInfo[]> {
    const errors: string[] = [];

    // Attempt 1: Modern Get-Printer + default printer check (Windows 8/10/11)
    const psGetPrinter = [
      '$ErrorActionPreference = "Stop"',
      '$defName = $null',
      'try {',
      '  Add-Type -AssemblyName System.Drawing',
      '  $defName = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName',
      '} catch {}',
      '$items = @(Get-Printer | ForEach-Object {',
      '  [PSCustomObject]@{',
      '    name = [string]$_.Name',
      '    isDefault = ($null -ne $defName -and [string]$_.Name -eq [string]$defName)',
      '    portName = [string]$_.PortName',
      '    status = [string]$_.PrinterStatus',
      '  }',
      '})',
      '$items | ConvertTo-Json -Compress',
    ].join('\n');

    // Attempt 2: CIM Win32_Printer fallback
    const psCim = [
      '$ErrorActionPreference = "Stop"',
      '$items = @(Get-CimInstance Win32_Printer | ForEach-Object {',
      '  [PSCustomObject]@{',
      '    name = [string]$_.Name',
      '    isDefault = [bool]$_.Default',
      '    portName = [string]$_.PortName',
      '    status = [string]$_.PrinterStatus',
      '  }',
      '})',
      '$items | ConvertTo-Json -Compress',
    ].join('\n');

    // Attempt 3: Pure .NET InstalledPrinters fallback (no WMI/CIM service required)
    const psDotNet = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Drawing',
      '$defName = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName',
      '$items = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object {',
      '  $n = [string]$_',
      '  [PSCustomObject]@{',
      '    name = $n',
      '    isDefault = ($n -eq [string]$defName)',
      '    portName = ""',
      '    status = ""',
      '  }',
      '})',
      '$items | ConvertTo-Json -Compress',
    ].join('\n');

    const attempts: Array<{ label: string; script: string }> = [
      { label: 'Get-Printer', script: psGetPrinter },
      { label: 'Win32_Printer', script: psCim },
      { label: 'InstalledPrinters', script: psDotNet },
    ];

    for (const attempt of attempts) {
      try {
        const { stdout } = await this.runWindowsPowerShell(attempt.script, { timeout: 15000 });
        const printers = this.parseWindowsPrinterJson(stdout);
        if (printers.length > 0) {
          this.lastDiscoveryError = null;
          return printers;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${attempt.label}: ${msg.split(/\r?\n/)[0]}`);
      }
    }

    // Attempt 4: Instant Windows Registry fallback (no PowerShell/WMI required)
    try {
      const regPrinters = await this.listWindowsPrintersFromRegistry();
      if (regPrinters.length > 0) {
        this.lastDiscoveryError = null;
        return regPrinters;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Registry: ${msg.split(/\r?\n/)[0]}`);
    }

    this.lastDiscoveryError = errors.length > 0 ? errors.join(' | ') : null;
    if (this.lastDiscoveryError) {
      console.warn('[printer] Windows printer discovery failed:', this.lastDiscoveryError);
    }
    return [];
  }

  private async listUnixPrinters(): Promise<OsPrinterInfo[]> {
    let stdout = '';
    try {
      const res = await execFileAsync('lpstat', ['-p', '-d'], { timeout: 10000 });
      stdout = res.stdout || '';
    } catch (err) {
      // lpstat -p -d exits non-zero when no default destination exists even though printers are listed
      const maybeOut = (err as { stdout?: string } | null)?.stdout;
      if (typeof maybeOut === 'string' && maybeOut.trim()) {
        stdout = maybeOut;
      } else {
        try {
          const fallback = await execFileAsync('lpstat', ['-p'], { timeout: 10000 });
          stdout = fallback.stdout || '';
        } catch {
          return [];
        }
      }
    }

    let defaultName: string | null = null;
    const defaultMatch = /system default destination:\s*(.+)$/im.exec(stdout);
    if (defaultMatch && defaultMatch[1].trim()) {
      defaultName = defaultMatch[1].trim();
    }

    const printers: OsPrinterInfo[] = [];
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const match = /^printer\s+(\S+)\s+(.*)$/i.exec(line.trim());
      if (!match) continue;
      const name = match[1].trim();
      const rest = match[2].trim();
      printers.push({
        name,
        isDefault: defaultName !== null && name.toLowerCase() === defaultName.toLowerCase(),
        isVirtual: isVirtualPrinterName(name),
        status: rest.includes('disabled')
          ? 'disabled'
          : rest.includes('printing')
            ? 'printing'
            : 'idle',
      });
    }
    return sortPrinters(printers);
  }

  public async listOsPrinters(): Promise<OsPrinterInfo[]> {
    if (process.platform === 'win32') {
      return this.listWindowsPrinters();
    }
    return this.listUnixPrinters();
  }

  private async sendImageToWindowsPrinter(
    imagePath: string,
    printerName: string | null,
    copies: number
  ): Promise<void> {
    const safeCopies = Math.max(1, Math.min(5, Math.round(copies)));
    // Uses built-in .NET System.Drawing.Printing with StandardPrintController for zero popups/dialogs.
    // All dynamic inputs are passed strictly through environment variables (no shell interpolation).
    const psPrintScript = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Drawing',
      '$imgPath = $env:MS_PRINT_IMAGE',
      '$printerName = $env:MS_PRINT_NAME',
      '$copies = [int]$env:MS_PRINT_COPIES',
      'if (-not (Test-Path -LiteralPath $imgPath)) { throw "Image file not found for printing." }',
      '$img = [System.Drawing.Image]::FromFile($imgPath)',
      '$doc = New-Object System.Drawing.Printing.PrintDocument',
      'try {',
      '  if ($printerName) { $doc.PrinterSettings.PrinterName = $printerName }',
      '  if (-not $doc.PrinterSettings.IsValid) { throw "Selected printer is not valid or unavailable: $printerName" }',
      '  $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController',
      '  $doc.PrinterSettings.Copies = [int16]([Math]::Max(1, [Math]::Min(5, $copies)))',
      '  $doc.DefaultPageSettings.Landscape = $false',
      '  $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)',
      '  $doc.OriginAtMargins = $false',
      '  foreach ($ps in $doc.PrinterSettings.PaperSizes) {',
      '    if ($ps.Kind -eq [System.Drawing.Printing.PaperKind]::A4 -or ($ps.PaperName -match "A4" -and $ps.Width -lt $ps.Height)) {',
      '      $doc.DefaultPageSettings.PaperSize = $ps',
      '      break',
      '    }',
      '  }',
      '  $doc.add_PrintPage({',
      '    param($sender, $e)',
      '    $bounds = $e.PageBounds',
      '    $scaleX = $bounds.Width / $img.Width',
      '    $scaleY = $bounds.Height / $img.Height',
      '    $scale = [Math]::Min($scaleX, $scaleY)',
      '    $drawW = $img.Width * $scale',
      '    $drawH = $img.Height * $scale',
      '    $drawX = $bounds.Left + ($bounds.Width - $drawW) / 2',
      '    $drawY = $bounds.Top + ($bounds.Height - $drawH) / 2',
      '    $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
      '    $e.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
      '    $e.Graphics.DrawImage($img, [float]$drawX, [float]$drawY, [float]$drawW, [float]$drawH)',
      '    $e.HasMorePages = $false',
      '  })',
      '  $doc.Print()',
      '} finally {',
      '  $doc.Dispose()',
      '  $img.Dispose()',
      '}',
    ].join('\n');

    await this.runWindowsPowerShell(psPrintScript, {
      timeout: 30000,
      env: {
        ...process.env,
        MS_PRINT_IMAGE: imagePath,
        MS_PRINT_NAME: printerName || '',
        MS_PRINT_COPIES: String(safeCopies),
      },
    });
  }

  private async sendTestPageToWindowsPrinter(printerName: string | null): Promise<void> {
    const psTestScript = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Drawing',
      '$printerName = $env:MS_PRINT_NAME',
      '$doc = New-Object System.Drawing.Printing.PrintDocument',
      'try {',
      '  if ($printerName) { $doc.PrinterSettings.PrinterName = $printerName }',
      '  if (-not $doc.PrinterSettings.IsValid) { throw "Selected printer is not valid or unavailable: $printerName" }',
      '  $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController',
      '  $doc.DefaultPageSettings.Landscape = $false',
      '  $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(25, 25, 25, 25)',
      '  foreach ($ps in $doc.PrinterSettings.PaperSizes) {',
      '    if ($ps.Kind -eq [System.Drawing.Printing.PaperKind]::A4 -or ($ps.PaperName -match "A4" -and $ps.Width -lt $ps.Height)) {',
      '      $doc.DefaultPageSettings.PaperSize = $ps',
      '      break',
      '    }',
      '  }',
      '  $doc.add_PrintPage({',
      '    param($sender, $e)',
      '    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(142, 46, 59), 2)',
      '    $titleFont = New-Object System.Drawing.Font("Georgia", 24, [System.Drawing.FontStyle]::Bold)',
      '    $bodyFont = New-Object System.Drawing.Font("Segoe UI", 12)',
      '    $brush = [System.Drawing.Brushes]::Black',
      '    try {',
      '      $r = $e.MarginBounds',
      '      $e.Graphics.DrawRectangle($pen, $r.X, $r.Y, $r.Width, $r.Height)',
      '      $e.Graphics.DrawString("Moment Studio", $titleFont, $brush, [float]($r.X + 40), [float]($r.Y + 48))',
      '      $e.Graphics.DrawString("A4 Silent Print Alignment Test", $bodyFont, $brush, [float]($r.X + 40), [float]($r.Y + 100))',
      '      $e.Graphics.DrawString("Printer: " + $sender.PrinterSettings.PrinterName, $bodyFont, $brush, [float]($r.X + 40), [float]($r.Y + 136))',
      '      $e.Graphics.DrawString("Paper: A4 (210 x 297 mm) - No Dialog Mode", $bodyFont, $brush, [float]($r.X + 40), [float]($r.Y + 166))',
      '      $e.Graphics.DrawString("Timestamp: " + (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $bodyFont, $brush, [float]($r.X + 40), [float]($r.Y + 196))',
      '    } finally {',
      '      $pen.Dispose(); $titleFont.Dispose(); $bodyFont.Dispose()',
      '    }',
      '    $e.HasMorePages = $false',
      '  })',
      '  $doc.Print()',
      '} finally {',
      '  $doc.Dispose()',
      '}',
    ].join('\n');

    await this.runWindowsPowerShell(psTestScript, {
      timeout: 30000,
      env: {
        ...process.env,
        MS_PRINT_NAME: printerName || '',
      },
    });
  }

  private async sendFileToOsSpooler(request: {
    imagePath?: string | null;
    pdfPath?: string | null;
    copies: number;
  }): Promise<void> {
    const safeCopies = Math.max(1, Math.min(5, Math.round(request.copies)));

    if (process.platform === 'win32') {
      // Prefer silent .NET PrintDocument using the composed A4 PNG/JPG (works with any printer driver, no PDF viewer needed)
      if (request.imagePath && fs.existsSync(request.imagePath)) {
        await this.sendImageToWindowsPrinter(request.imagePath, this.osPrinterName, safeCopies);
        return;
      }
      if (request.pdfPath && fs.existsSync(request.pdfPath)) {
        for (let i = 0; i < safeCopies; i++) {
          await this.runWindowsPowerShell(
            'Start-Process -FilePath $env:MS_PRINT_PDF -Verb Print -WindowStyle Hidden',
            {
              timeout: 15000,
              env: { ...process.env, MS_PRINT_PDF: request.pdfPath },
            }
          );
        }
        return;
      }
      throw new Error('No printable A4 image or PDF file found on disk.');
    }

    const filePath =
      request.pdfPath && fs.existsSync(request.pdfPath)
        ? request.pdfPath
        : request.imagePath && fs.existsSync(request.imagePath)
          ? request.imagePath
          : null;
    if (!filePath) {
      throw new Error('No printable A4 file found on disk.');
    }
    const args = ['-n', String(safeCopies), '-o', 'media=A4'];
    if (this.osPrinterName) {
      args.push('-d', this.osPrinterName);
    }
    args.push(filePath);
    await execFileAsync('lp', args, { timeout: 20000 });
  }

  public configure(config: {
    method?: PrinterConnectionMethod;
    paperWidthMm?: 58 | 80;
    printDensity?: number;
    copies?: number;
    printMode?: PrintMode;
  }): PrinterStatusInfo {
    if (config.method && VALID_METHODS.has(config.method) && config.method !== this.method) {
      this.method = config.method;
      this.state = 'disconnected';
      this.bleConnected = false;
      this.osPrinterName = null;
      this.deviceName =
        this.method === 'simulated'
          ? 'Simulated Thermal Printer (Standby)'
          : this.method === 'bluetooth-ble'
            ? 'BLE Thermal Printer (Unpaired)'
            : 'USB / OS Spooler Printer (Unconfigured)';
      this.message =
        this.method === 'simulated'
          ? 'Switched to Simulated Printer adapter. Click Connect Printer to enable test queue.'
          : this.method === 'bluetooth-ble'
            ? 'Use the BLE Pair button in PC Settings to connect a compatible BLE GATT thermal printer.'
            : 'Click Connect Printer to detect and link any USB, Wi-Fi, or OS-installed printer on this PC.';
    }
    if (config.paperWidthMm) this.paperWidthMm = config.paperWidthMm;
    if (typeof config.printDensity === 'number') {
      this.printDensity = Math.min(5, Math.max(1, config.printDensity));
    }
    if (typeof config.copies === 'number') {
      this.copies = Math.min(5, Math.max(1, config.copies));
    }
    if (config.printMode && VALID_PRINT_MODES.has(config.printMode)) {
      this.printMode = config.printMode;
      this.message =
        this.printMode === 'GALLERY_ONLY'
          ? 'GALLERY_ONLY mode active — photographs are saved locally without physical printing.'
          : 'LIVE print mode active — completed compositions will route to the active printer adapter.';
    }
    return this.getStatus();
  }

  public async connect(options?: PrinterConnectOptions): Promise<PrinterStatusInfo> {
    if (options && (options.method || options.printMode || typeof options.copies === 'number')) {
      this.configure({
        method: options.method,
        printMode: options.printMode,
        copies: options.copies,
      });
    }

    if (this.method === 'simulated') {
      this.state = 'connected';
      this.osPrinterName = null;
      this.deviceName = 'Simulated Mini Thermal Printer (58/80mm)';
      this.message =
        this.printMode === 'GALLERY_ONLY'
          ? 'Simulated printer ready. Switch Print Mode to LIVE to route session prints.'
          : 'Simulated printer connected and ready for LIVE test jobs.';
      return this.getStatus();
    }

    if (this.method === 'bluetooth-ble') {
      if (options?.bleDeviceName) {
        this.bleConnected = true;
        this.osPrinterName = null;
        this.state = 'connected';
        this.deviceName = options.bleDeviceName;
        this.message = `BLE GATT printer linked (${options.bleServiceUuid ?? 'Custom GATT'}).`;
      } else {
        this.bleConnected = false;
        this.state = 'error';
        this.deviceName = 'BLE Printer Not Linked';
        this.message =
          'No BLE thermal printer handshake completed. Mini printers using Bluetooth Classic SPP require an OS virtual COM / spooler bridge.';
      }
      return this.getStatus();
    }

    // usb-driver: discover all installed OS printers (USB, Wi-Fi, Copy 1, etc.) and select requested or best physical printer
    const printers = await this.listOsPrinters();
    const chosen = selectBestOsPrinter(printers, options?.printerName);
    if (chosen) {
      this.osPrinterName = chosen.name;
      this.state = 'connected';
      this.deviceName = chosen.name;
      const virtualNote = chosen.isVirtual
        ? ' (Note: virtual PDF/document printer selected — pick your physical printer if one is plugged in.)'
        : '';
      this.message =
        this.printMode === 'LIVE'
          ? `Connected to ${chosen.name}. Completed A4 sheets print automatically with no dialog.${virtualNote}`
          : `Connected to ${chosen.name}. Switch Print Mode to LIVE for automatic silent A4 printing.${virtualNote}`;
      return this.getStatus();
    }

    this.osPrinterName = null;
    this.state = 'error';
    this.deviceName = 'No OS Printer Found';
    this.message = this.lastDiscoveryError
      ? `No installed printer was detected (${this.lastDiscoveryError}). Make sure your printer is turned on and installed in OS Printers & Scanners.`
      : 'No installed printer was detected on this server. Make sure your printer is plugged in, turned on, installed in OS Printers & Scanners, and run Moment Studio locally on that PC.';
    return this.getStatus();
  }

  public async disconnect(): Promise<PrinterStatusInfo> {
    this.state = 'disconnected';
    this.bleConnected = false;
    this.osPrinterName = null;
    this.deviceName =
      this.method === 'simulated'
        ? 'Simulated Thermal Printer (Disconnected)'
        : 'Thermal Printer (Disconnected)';
    this.message = 'Printer disconnected. Gallery saving continues uninterrupted.';
    return this.getStatus();
  }

  public getStatus(): PrinterStatusInfo {
    return {
      state: this.state,
      method: this.method,
      deviceName: this.deviceName,
      selectedPrinterName: this.osPrinterName,
      paperWidthMm: this.paperWidthMm,
      printDensity: this.printDensity,
      copies: this.copies,
      printMode: this.printMode,
      queue: [...this.queue],
      history: [...this.history].slice(0, 20),
      message: this.message,
    };
  }

  public getDeviceSummary(): DeviceStatusSummary {
    return {
      state: this.state,
      label:
        this.state === 'connected'
          ? this.method === 'simulated'
            ? 'Simulated Printer Ready'
            : this.deviceName
          : this.state === 'error'
            ? 'Printer Unavailable'
            : 'Printer Disconnected',
      detail: `${this.printMode} · ${this.paperWidthMm}mm`,
      updatedAt: Date.now(),
    };
  }

  public async print(request: PrintRequest): Promise<PrintJob> {
    const jobId = `job_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;

    // Silent OS spooler path for local PC A4 printing (no browser print dialog)
    if (this.method === 'usb-driver' && request.isA4 && (request.imagePath || request.pdfPath)) {
      if (this.printMode === 'GALLERY_ONLY') {
        const skippedJob: PrintJob = {
          id: jobId,
          sessionId: request.sessionId,
          title: request.title,
          copies: request.copies,
          paperWidthMm: request.paperWidthMm,
          status: 'skipped-gallery-only',
          createdAt: Date.now(),
          completedAt: Date.now(),
          note: 'Saved to gallery (PRINT_MODE = GALLERY_ONLY; no physical print sent).',
        };
        this.history.unshift(skippedJob);
        return skippedJob;
      }

      const hasPrintableFile =
        Boolean(request.imagePath && fs.existsSync(request.imagePath)) ||
        Boolean(request.pdfPath && fs.existsSync(request.pdfPath));

      if (this.state !== 'connected' || !hasPrintableFile) {
        const failedJob: PrintJob = {
          id: jobId,
          sessionId: request.sessionId,
          title: request.title,
          copies: request.copies,
          paperWidthMm: request.paperWidthMm,
          status: 'failed',
          createdAt: Date.now(),
          completedAt: Date.now(),
          note:
            this.state !== 'connected'
              ? 'OS printer is not connected. Saved to gallery instead.'
              : 'Printable A4 image/PDF file missing on disk. Saved to gallery instead.',
        };
        this.history.unshift(failedJob);
        return failedJob;
      }

      const activeJob: PrintJob = {
        id: jobId,
        sessionId: request.sessionId,
        title: request.title,
        copies: request.copies,
        paperWidthMm: request.paperWidthMm,
        status: 'printing',
        createdAt: Date.now(),
        note: `Sending A4 sheet silently to ${this.deviceName} (${request.copies} cop${request.copies > 1 ? 'ies' : 'y'})`,
      };
      this.queue.push(activeJob);
      try {
        await this.sendFileToOsSpooler({
          imagePath: request.imagePath,
          pdfPath: request.pdfPath,
          copies: request.copies,
        });
        this.queue = this.queue.filter((q) => q.id !== jobId);
        const completedJob: PrintJob = {
          ...activeJob,
          status: 'completed',
          completedAt: Date.now(),
          note: `Printed silently to ${this.deviceName} (A4)`,
        };
        this.history.unshift(completedJob);
        return completedJob;
      } catch (err) {
        this.queue = this.queue.filter((q) => q.id !== jobId);
        const failedJob: PrintJob = {
          ...activeJob,
          status: 'failed',
          completedAt: Date.now(),
          note:
            err instanceof Error
              ? `OS spooler print failed: ${err.message}`
              : 'OS spooler print failed.',
        };
        this.history.unshift(failedJob);
        return failedJob;
      }
    }

    // Strict safety guard: NEVER send an A4 PDF document directly to a 57/58/80mm thermal printer
    if (request.imagePath && request.imagePath.toLowerCase().endsWith('.pdf')) {
      const blockedJob: PrintJob = {
        id: jobId,
        sessionId: request.sessionId,
        title: request.title,
        copies: request.copies,
        paperWidthMm: request.paperWidthMm,
        status: 'failed',
        createdAt: Date.now(),
        completedAt: Date.now(),
        note: 'Blocked: A4 PDF sheets cannot be routed directly to a thermal printer.',
      };
      this.history.unshift(blockedJob);
      return blockedJob;
    }

    if (this.printMode === 'GALLERY_ONLY') {
      const skippedJob: PrintJob = {
        id: jobId,
        sessionId: request.sessionId,
        title: request.title,
        copies: request.copies,
        paperWidthMm: request.paperWidthMm,
        status: 'skipped-gallery-only',
        createdAt: Date.now(),
        completedAt: Date.now(),
        note: 'Saved to gallery (PRINT_MODE = GALLERY_ONLY; no physical print sent).',
      };
      this.history.unshift(skippedJob);
      return skippedJob;
    }

    if (this.state !== 'connected') {
      const failedJob: PrintJob = {
        id: jobId,
        sessionId: request.sessionId,
        title: request.title,
        copies: request.copies,
        paperWidthMm: request.paperWidthMm,
        status: 'failed',
        createdAt: Date.now(),
        completedAt: Date.now(),
        note: 'Printer is not connected. Saved to gallery instead.',
      };
      this.history.unshift(failedJob);
      return failedJob;
    }

    const activeJob: PrintJob = {
      id: jobId,
      sessionId: request.sessionId,
      title: request.title,
      copies: request.copies,
      paperWidthMm: request.paperWidthMm,
      status: 'printing',
      createdAt: Date.now(),
      note:
        this.method === 'simulated'
          ? `Simulated ESC/POS rasterization (${request.paperWidthMm}mm, density ${request.printDensity}/5, ${request.copies} cop${request.copies > 1 ? 'ies' : 'y'})`
          : `Dispatched to ${this.deviceName}`,
    };

    this.queue.push(activeJob);

    await new Promise((resolve) => setTimeout(resolve, 1400));

    this.queue = this.queue.filter((q) => q.id !== jobId);
    const completedJob: PrintJob = {
      ...activeJob,
      status: this.method === 'simulated' || this.bleConnected ? 'completed' : 'failed',
      completedAt: Date.now(),
    };
    this.history.unshift(completedJob);
    return completedJob;
  }

  public async testPrint(): Promise<PrintJob> {
    const jobId = `test_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    if (this.state !== 'connected') {
      const failed: PrintJob = {
        id: jobId,
        sessionId: 'test',
        title: 'Moment Studio Alignment Test',
        copies: 1,
        paperWidthMm: this.paperWidthMm,
        status: 'failed',
        createdAt: Date.now(),
        completedAt: Date.now(),
        note: 'Connect printer before running a test print.',
      };
      this.history.unshift(failed);
      return failed;
    }

    const job: PrintJob = {
      id: jobId,
      sessionId: 'test',
      title: 'Moment Studio Alignment Test',
      copies: 1,
      paperWidthMm: this.paperWidthMm,
      status: 'printing',
      createdAt: Date.now(),
      note:
        this.method === 'simulated'
          ? `Simulated ${this.paperWidthMm}mm thermal test receipt (density ${this.printDensity}/5)`
          : `Sending silent A4 test page to ${this.deviceName}`,
    };
    this.queue.push(job);

    if (this.method === 'usb-driver' && process.platform === 'win32') {
      try {
        await this.sendTestPageToWindowsPrinter(this.osPrinterName);
        this.queue = this.queue.filter((q) => q.id !== jobId);
        const done: PrintJob = {
          ...job,
          status: 'completed',
          completedAt: Date.now(),
          note: `Silent A4 test page sent to ${this.deviceName}`,
        };
        this.history.unshift(done);
        return done;
      } catch (err) {
        this.queue = this.queue.filter((q) => q.id !== jobId);
        const failed: PrintJob = {
          ...job,
          status: 'failed',
          completedAt: Date.now(),
          note:
            err instanceof Error
              ? `A4 test print failed: ${err.message}`
              : 'A4 test print failed.',
        };
        this.history.unshift(failed);
        return failed;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 900));
    this.queue = this.queue.filter((q) => q.id !== jobId);

    const done: PrintJob = {
      ...job,
      status: 'completed',
      completedAt: Date.now(),
    };
    this.history.unshift(done);
    return done;
  }
}

export const printerService = new ModularPrinterService();
