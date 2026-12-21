# Makes this shell, and what it starts, create objects owned by its user. An elevated process owns
# what it creates as the Administrators group, and neither the app nor the `mirall` command uses a
# back end whose pipe is owned by a group: on a runner, which is always elevated, a test that starts
# a back end and a client of it dot-sources this first, and both then run as an ordinary logon does.
Add-Type -Namespace Native -Name Token -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
[DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
[DllImport("advapi32.dll", SetLastError = true)] public static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr info, int length);
'@
$TOKEN_QUERY = 0x8
$TOKEN_ADJUST_DEFAULT = 0x80
$TOKEN_OWNER = 4
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$bytes = New-Object byte[] $user.BinaryLength
$user.GetBinaryForm($bytes, 0)
$sid = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $sid, $bytes.Length)
$token = [IntPtr]::Zero
if (-not [Native.Token]::OpenProcessToken([Native.Token]::GetCurrentProcess(), $TOKEN_QUERY -bor $TOKEN_ADJUST_DEFAULT, [ref]$token)) { throw 'the process token could not be opened' }
if (-not [Native.Token]::SetTokenInformation($token, $TOKEN_OWNER, [ref]$sid, [IntPtr]::Size)) { throw 'the default owner could not be set' }
