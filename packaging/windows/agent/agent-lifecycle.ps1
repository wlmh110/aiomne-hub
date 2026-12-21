#Requires -Version 5.1
# Shared by source and bundled installers. Only manage this user's exact entry
# point. A listener on the desktop port alone is never permission to stop it.
function Test-AIOmneAgentCommand([string]$CommandLine, [string]$Entry) {
    $entryPath = [IO.Path]::GetFullPath($Entry)
    $scriptArg = '"?' + [regex]::Escape($entryPath) + '"?'
    $exe = '^\s*(?:"[^"]+"|\S+)\s+'
    if ([IO.Path]::GetFileName($entryPath) -eq 'agent.cjs') {
        # Bundled Node and Electron's ELECTRON_RUN_AS_NODE both run the bundle directly.
        $pattern = $exe + $scriptArg + '(?:\s+--hub\s+|\s*$)'
    }
    else {
        # Previous WScript launchers used tsx CLI, which spawned another Node
        # with --require preflight.cjs --import file:///.../loader.mjs.
        $root = [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $entryPath) '..\..\..'))
        $tsx = [regex]::Escape((Join-Path $root 'node_modules\tsx\dist\'))
        $cli = '"?' + $tsx + 'cli\.mjs"?'
        $child = '--require\s+"?' + $tsx + 'preflight\.cjs"?\s+--import\s+"?file:///\S+/tsx/dist/loader\.mjs"?'
        $pattern = $exe + '(?:--import\s+tsx|' + $cli + '|' + $child + ')\s+' + $scriptArg + '\s*$'
    }
    return [regex]::IsMatch($CommandLine, $pattern, 'IgnoreCase')
}

function Get-AIOmneAgentProcess([string]$Entry) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $filter = "Name = 'node.exe' OR Name = 'AIOmne.exe'"
    foreach ($item in (Get-CimInstance Win32_Process -Filter $filter -ErrorAction Stop)) {
        if (!$item.CommandLine -or !(Test-AIOmneAgentCommand $item.CommandLine $Entry)) { continue }
        $owner = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid -ErrorAction Stop
        if ($owner.ReturnValue -eq 0 -and $owner.Sid -eq $sid) {
            # Never return the command line. Bundled agents may have secret arguments.
            [pscustomobject]@{ Id = $item.ProcessId; Created = $item.CreationDate }
        }
    }
}

function Stop-AIOmneAgentTask([string]$TaskName, [string]$Entry) {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -in 'Running', 'Queued') {
        Stop-ScheduledTask -InputObject $task -ErrorAction Stop
        # Managed agents normally notice the loss of their launcher within 1s.
        $deadline = [DateTime]::UtcNow.AddSeconds(3)
        while ((Get-AIOmneAgentProcess $Entry) -and [DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 200
        }
    }
    # Older launchers can leave both tsx and the actual agent behind. A process
    # may already be gone, or its PID reused, by the time we obtain the handle.
    foreach ($candidate in (Get-AIOmneAgentProcess $Entry)) {
        $proc = Get-Process -Id $candidate.Id -ErrorAction SilentlyContinue
        if (!$proc) { continue }
        try {
            $null = $proc.Handle
            if ([Math]::Abs(($proc.StartTime - $candidate.Created).TotalMilliseconds) -ge 1) { continue }
            if (!$proc.HasExited) { $proc.Kill() }
            if (!$proc.WaitForExit(5000)) { throw "Agent $($candidate.Id) did not exit." }
        }
        catch {
            if (!$proc.HasExited) { throw }
        }
        finally { $proc.Dispose() }
    }
    if (Get-AIOmneAgentProcess $Entry) { throw 'The previous AIOmne agent is still running.' }
}

function Wait-AIOmneAgentReady([string]$Entry, [ref]$Configured) {
    $file = Join-Path $env:USERPROFILE '.aiomne\local-token.json'
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 350
        $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8791 -State Listen -ErrorAction SilentlyContinue
        if (!$listener) { continue }
        $agents = @(Get-AIOmneAgentProcess $Entry)
        if ($agents.Count -ne 1 -or $agents[0].Id -ne $listener.OwningProcess) {
            throw 'Another process owns 127.0.0.1:8791. The AIOmne upgrade could not be verified.'
        }
        # The file survives restarts. Require a live authenticated response
        # from the process that actually owns the socket, without exporting a code.
        try {
            $auth = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
            if ($auth.port -ne 8791 -or !$auth.token) { continue }
            $request = [Net.WebRequest]::Create('http://127.0.0.1:8791/status')
            $request.Proxy = $null
            $request.AllowAutoRedirect = $false
            $request.Timeout = 2000
            $request.ReadWriteTimeout = 2000
            $request.Headers.Add('x-aiomne-token', $auth.token)
            $response = $request.GetResponse()
            try {
                $reader = New-Object IO.StreamReader($response.GetResponseStream())
                try { $status = $reader.ReadToEnd() | ConvertFrom-Json }
                finally { $reader.Dispose() }
            }
            finally { $response.Dispose() }
            if ($status.ok -and $status.pid -eq $listener.OwningProcess) {
                if ($null -ne $Configured) { $Configured.Value = $status.configured }
                return [bool]$status.connected
            }
        }
        catch { } # Token write or local API startup still in progress.
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'AIOmne did not confirm its local control API on 127.0.0.1:8791. Check the scheduled task and agent log.'
}
