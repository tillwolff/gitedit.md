# Sets the current user's system proxy the way Settings > Network & internet > Proxy does (WinINet's per-connection
# options, which Chromium reads through WinHTTP), then tells running programs the settings changed. For the live AI
# checks workflow's company-proxy job (T15); writing only the ProxyEnable/ProxyServer registry values is not enough on
# current Windows.
#
#   pwsh scripts/set-windows-proxy.ps1 -Server 127.0.0.1:8899 [-Bypass '<local>']
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [string]$Bypass = '<local>'
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class GitEditWinInetProxy {
  // INTERNET_PER_CONN_OPTION: a DWORD and a union of DWORD, string pointer and FILETIME (8 bytes, pointer-aligned).
  [StructLayout(LayoutKind.Sequential)]
  struct Option { public int dwOption; public IntPtr value; }

  // INTERNET_PER_CONN_OPTION_LIST
  [StructLayout(LayoutKind.Sequential)]
  struct OptionList { public int dwSize; public IntPtr pszConnection; public int dwOptionCount; public int dwOptionError; public IntPtr pOptions; }

  [DllImport("wininet.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);

  const int INTERNET_PER_CONN_FLAGS = 1, INTERNET_PER_CONN_PROXY_SERVER = 2, INTERNET_PER_CONN_PROXY_BYPASS = 3;
  const int PROXY_TYPE_DIRECT = 1, PROXY_TYPE_PROXY = 2;
  const int INTERNET_OPTION_REFRESH = 37, INTERNET_OPTION_SETTINGS_CHANGED = 39, INTERNET_OPTION_PER_CONNECTION_OPTION = 75;

  public static void Set(string server, string bypass) {
    var options = new Option[3];
    options[0].dwOption = INTERNET_PER_CONN_FLAGS;
    options[0].value = new IntPtr(PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY);
    options[1].dwOption = INTERNET_PER_CONN_PROXY_SERVER;
    options[1].value = Marshal.StringToHGlobalUni(server);
    options[2].dwOption = INTERNET_PER_CONN_PROXY_BYPASS;
    options[2].value = Marshal.StringToHGlobalUni(bypass);
    int size = Marshal.SizeOf(typeof(Option));
    IntPtr buffer = Marshal.AllocHGlobal(size * options.Length);
    for (int i = 0; i < options.Length; i++) Marshal.StructureToPtr(options[i], new IntPtr(buffer.ToInt64() + i * size), false);
    var list = new OptionList { dwSize = Marshal.SizeOf(typeof(OptionList)), pszConnection = IntPtr.Zero, dwOptionCount = options.Length, dwOptionError = 0, pOptions = buffer };
    IntPtr pList = Marshal.AllocHGlobal(list.dwSize);
    Marshal.StructureToPtr(list, pList, false);
    if (!InternetSetOption(IntPtr.Zero, INTERNET_OPTION_PER_CONNECTION_OPTION, pList, list.dwSize)) throw new Win32Exception();
    if (!InternetSetOption(IntPtr.Zero, INTERNET_OPTION_SETTINGS_CHANGED, IntPtr.Zero, 0)) throw new Win32Exception();
    if (!InternetSetOption(IntPtr.Zero, INTERNET_OPTION_REFRESH, IntPtr.Zero, 0)) throw new Win32Exception();
  }
}
'@

[GitEditWinInetProxy]::Set($Server, $Bypass)
$settings = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
Write-Host "[set-windows-proxy] ProxyEnable=$($settings.ProxyEnable) ProxyServer=$($settings.ProxyServer) ProxyOverride=$($settings.ProxyOverride)"
if ($settings.ProxyEnable -ne 1 -or $settings.ProxyServer -ne $Server) { throw "The system proxy is not $Server after setting it." }
