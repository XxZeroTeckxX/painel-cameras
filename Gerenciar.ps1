#requires -version 5.1
<#
.SYNOPSIS
  Instala/gerencia o servico de cameras (go2rtc) para iniciar com o Windows.

.DESCRIPTION
  Tudo fica dentro desta pasta. No sistema, o instalador cria apenas:
    - a tarefa agendada \Cameras\Cameras (inicia no boot, como SYSTEM, sem precisar de login)
    - regras de firewall do grupo "Cameras" (rede Privada/Dominio)

.EXAMPLE
  .\Gerenciar.ps1                 # menu
  .\Gerenciar.ps1 -Acao instalar
  .\Gerenciar.ps1 -Acao status
#>
[CmdletBinding()]
param(
    [ValidateSet('menu', 'instalar', 'desinstalar', 'iniciar', 'parar', 'reiniciar', 'status', 'abrir', 'logs', 'verificar')]
    [string]$Acao = 'menu',
    [switch]$SemPausa,
    # SID de quem pediu a instalacao (repassado ao reabrir como administrador): mantem
    # permissao de edicao da pasta para essa conta
    [string]$Dono = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$Root      = $PSScriptRoot
$Bin       = Join-Path $Root 'bin'
$Node      = Join-Path $Bin 'node.exe'
$Go2rtc    = Join-Path $Bin 'go2rtc.exe'
$Ffmpeg    = Join-Path $Bin 'ffmpeg.exe'
$Launcher  = Join-Path $Root 'service\launcher.js'
$LogDir    = Join-Path $Root 'logs'
$TaskName  = 'Cameras'
$TaskPath  = '\Cameras\'
$FwGroup   = 'Cameras'
$TsRule    = 'Cameras-TailscaleBloqueio'
$TsExe     = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
# "Parar" grava este arquivo: o servico fica parado ate Iniciar/Reiniciar/Instalar ou ate o PC
# reiniciar (o launcher.js confere no inicio). A tarefa continua ativa: o servico volta no boot.
$StopFlag  = Join-Path $Root 'config\parado'

function Get-EnvValue([string]$Name, [string]$Default) {
    # mesmas regras do launcher.js: ultima ocorrencia vale, aspas sao removidas, vazio = padrao
    $value = ''
    $file = Join-Path $Root '.env'
    if (Test-Path -LiteralPath $file) {
        foreach ($line in Get-Content -LiteralPath $file -Encoding UTF8) {
            if ($line -match "^\s*$Name\s*=(.*)$") {
                $value = $Matches[1].Trim()
                if ($value.Length -ge 2 -and (($value[0] -eq '"' -and $value[-1] -eq '"') -or ($value[0] -eq "'" -and $value[-1] -eq "'"))) {
                    $value = $value.Substring(1, $value.Length - 2)
                }
            }
        }
    }
    if ($value) { return $value }
    return $Default
}
$Port = Get-EnvValue 'CAMERAS_PORT' '80'

function Test-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-Elevated([string]$A) {
    if (Test-Admin) { return $false }
    Write-Host "Pedindo permissao de administrador..." -ForegroundColor Yellow
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $argList = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Acao $A -Dono $sid"
    # -SemPausa vale tambem para a janela de administrador
    if ($SemPausa) { $argList += ' -SemPausa' }
    try {
        $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait -PassThru
    } catch {
        # "Nao" na janela do Windows (UAC): nada foi feito; o menu continua aberto
        Write-Host 'Permissao de administrador negada ou cancelada; nada foi alterado.' -ForegroundColor Yellow
        return $true
    }
    if ($p.ExitCode -ne 0) { Write-Host "A operacao terminou com erro (codigo $($p.ExitCode))." -ForegroundColor Red }
    return $true
}

# Espera a tarefa parar de fato (com "IgnoreNew", iniciar antes disso seria ignorado)
function Wait-TaskStopped {
    for ($i = 0; $i -lt 30; $i++) {
        $t = Get-Task
        if (-not $t -or $t.State -ne 'Running') { return }
        Start-Sleep -Milliseconds 500
    }
}

function Stop-Service2([switch]$Disable) {
    if (Get-Task) {
        # -Disable: tarefa desativada (nao usado pelo "Parar", que usa $StopFlag)
        if ($Disable) { Disable-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath | Out-Null }
        Stop-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
    }
    Stop-OurProcesses
    Wait-TaskStopped
}

function Start-Service2 {
    if (-not (Get-Task)) { throw 'Tarefa nao instalada: rode Instalar.cmd' }
    Remove-Item -LiteralPath $StopFlag -Force -ErrorAction SilentlyContinue
    Enable-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath | Out-Null
    Start-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath
}

function Get-Task { Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue }

function Stop-OurProcesses {
    # encerra go2rtc, ffmpeg e a ponte/launcher que rodam a partir desta pasta
    Get-CimInstance Win32_Process -Filter "Name='go2rtc.exe' OR Name='ffmpeg.exe' OR Name='ffprobe.exe' OR Name='node.exe'" |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($Bin, [StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Remove-FirewallRules {
    # Remove por nome, um a um. A mesma regra pode aparecer mais de uma vez na listagem;
    # apagar a "segunda" da "arquivo nao encontrado" -- isso nao e erro (ela ja sumiu).
    $ErrorActionPreference = 'Continue'
    $names = @(Get-NetFirewallRule -Group $FwGroup -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    # tambem regras soltas para os nossos programas (ex.: "bloquear" criadas pelo aviso do Windows Firewall)
    $ours = @($Go2rtc, $Ffmpeg, $Node, (Join-Path $Bin 'ffprobe.exe'))
    $names += @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue |
        Where-Object { $p = $_.Program; $ours | Where-Object { $_ -ieq $p } } |
        Get-NetFirewallRule -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    foreach ($n in ($names | Sort-Object -Unique)) {
        Remove-NetFirewallRule -Name $n -ErrorAction SilentlyContinue
    }
    $left = @(Get-NetFirewallRule -Group $FwGroup -ErrorAction SilentlyContinue).Count
    if ($left) { Write-Host "  AVISO: $left regra(s) antiga(s) nao puderam ser removidas" -ForegroundColor Yellow }
}

function Set-FolderPermissions {
    # Sem isto a pasta herda "Usuarios autenticados: Modificar" do drive: qualquer conta do
    # Windows poderia editar os scripts que rodam como SYSTEM. Fica: SYSTEM e Administradores
    # (controle total) e a conta que pediu a instalacao (modificar). Outras contas do Windows
    # nao leem nada: o .env e v380\camera.pass tem as senhas das cameras.
    $ErrorActionPreference = 'Continue'   # icacls escreve no stderr; nao transformar em excecao
    $owner = $Dono
    if (-not $owner) { $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    $grants = @('*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "*${owner}:(OI)(CI)M")
    $out = & icacls.exe $Root /inheritance:r /grant:r @grants /Q 2>&1
    if ($LASTEXITCODE -ne 0) { throw "icacls falhou: $out" }
    # /grant:r so troca as contas citadas: tira explicitamente Usuarios, Usuarios autenticados
    # e Todos (instalacoes antigas davam leitura a Usuarios)
    $out = & icacls.exe $Root /remove:g '*S-1-5-32-545' '*S-1-5-11' '*S-1-1-0' /Q 2>&1
    if ($LASTEXITCODE -ne 0) { Write-Host "Aviso (icacls /remove): $out" -ForegroundColor Yellow }
    # arquivos e subpastas passam a herdar somente estas permissoes
    $out = & icacls.exe (Join-Path $Root '*') /reset /T /C /Q 2>&1
    if ($LASTEXITCODE -ne 0) { Write-Host "Aviso (icacls /reset): $out" -ForegroundColor Yellow }
    # chave do certificado HTTPS: so SYSTEM e Administradores (o /reset acima a tinha liberado)
    # (permissao so na pasta; os arquivos dela passam a herdar da pasta: (OI)(CI) e para pastas)
    $tlsDir = Join-Path $Root 'config\tls'
    if (Test-Path -LiteralPath $tlsDir) {
        $out = & icacls.exe $tlsDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /C /Q 2>&1
        if ($LASTEXITCODE -ne 0) { Write-Host "Aviso (icacls config\tls): $out" -ForegroundColor Yellow }
        $out = & icacls.exe (Join-Path $tlsDir '*') /reset /C /Q 2>&1
        if ($LASTEXITCODE -ne 0) { Write-Host "Aviso (icacls config\tls\*): $out" -ForegroundColor Yellow }
    }
}

function Install-Service {
    foreach ($f in $Node, $Go2rtc, $Ffmpeg, $Launcher, (Join-Path $Root '.env')) {
        if (-not (Test-Path -LiteralPath $f)) { throw "Arquivo nao encontrado: $f" }
    }

    $failures = 0
    try {
        Write-Host '1/5 Encerrando instancias anteriores...'
        Stop-Service2

        Write-Host '2/5 Criando tarefa de inicializacao (SYSTEM, no boot)...'
        $action    = New-ScheduledTaskAction -Execute $Node -Argument "`"$Launcher`"" -WorkingDirectory $Root
        $boot      = New-ScheduledTaskTrigger -AtStartup
        $boot.Delay = 'PT30S'   # da tempo para a rede subir
        # de 5 em 5 min: se o servico tiver caido, a tarefa o inicia de novo (rodando, e ignorado:
        # IgnoreNew). O "reiniciar se falhar" do Windows nao cobre um programa que saiu com erro.
        $watch     = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) `
                        -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 9999)
        $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                        -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
                        -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -Priority 5
        Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Action $action -Trigger @($boot, $watch) `
            -Principal $principal -Settings $settings -Force `
            -Description "Painel de cameras (go2rtc). Pasta: $Root" | Out-Null

        Write-Host '3/5 Configurando firewall (redes Privada/Dominio: LAN e Tailscale)...'
        Remove-FirewallRules
        $lanTs = @('LocalSubnet', '100.64.0.0/10', 'fd7a:115c:a1e0::/48')
        $tsOnly = @('100.64.0.0/10', 'fd7a:115c:a1e0::/48')
        # Somente rede local e Tailscale: mesmo com redirecionamento de porta no roteador,
        # conexoes vindas da internet sao recusadas pelo Windows.
        $failures += Add-FwRule @{ DisplayName = "Cameras - painel web porta $Port (porteiro node) - so LAN e Tailscale"
            Action = 'Allow'; Program = $Node; Protocol = 'TCP'; LocalPort = "$Port"; Profile = 'Private,Domain'; RemoteAddress = $lanTs }
        # HTTPS do app na rede local (certificado do Tailscale; ver service\tls.js). No Tailscale
        # quem atende a 443 e o proprio Tailscale (tailscale serve), entao so rede local aqui.
        $httpsPort = Get-EnvValue 'CAMERAS_HTTPS_PORT' '443'
        $failures += Add-FwRule @{ DisplayName = "Cameras - painel HTTPS porta $httpsPort (porteiro node) - so rede local"
            Action = 'Allow'; Program = $Node; Protocol = 'TCP'; LocalPort = "$httpsPort"; Profile = 'Private,Domain'; RemoteAddress = 'LocalSubnet' }
        $failures += Add-FwRule @{ DisplayName = 'Cameras - video WebRTC (go2rtc) - so LAN e Tailscale'
            Action = 'Allow'; Program = $Go2rtc; Profile = 'Private,Domain'; RemoteAddress = $lanTs }
        $failures += Add-FwRule @{ DisplayName = 'Cameras - video RTSP/UDP das cameras (ffmpeg)'
            Action = 'Allow'; Program = $Ffmpeg; Protocol = 'UDP'; Profile = 'Private,Domain'; RemoteAddress = 'LocalSubnet' }
        # Ligadas/desligadas pelo servico conforme a conta ativa no Tailscale (TAILSCALE_CONTA no .env).
        # Nascem ligadas (bloqueado); o servico libera em segundos se a conta for a certa.
        $failures += Add-FwRule @{ Name = $TsRule; DisplayName = 'Cameras - bloqueio do video no Tailscale (outra conta ativa)'
            Action = 'Block'; Program = $Go2rtc; Profile = 'Any'; RemoteAddress = $tsOnly; Enabled = 'True' }
        $failures += Add-FwRule @{ Name = "$TsRule-Painel"; DisplayName = 'Cameras - bloqueio do painel no Tailscale (outra conta ativa)'
            Action = 'Block'; Program = $Node; Profile = 'Any'; RemoteAddress = $tsOnly; Enabled = 'True' }
        # mini-DNS do nome do painel (CAMERAS_DNS_NOME) para quem vem pelo Tailscale (Split DNS)
        $failures += Add-FwRule @{ DisplayName = 'Cameras - nome do painel no Tailscale (DNS, node UDP 53)'
            Action = 'Allow'; Program = $Node; Protocol = 'UDP'; LocalPort = '53'; Profile = 'Private,Domain'; RemoteAddress = $tsOnly }

        Write-Host '4/5 Protegendo a pasta (o servico roda como SYSTEM)...'
        try { Set-FolderPermissions } catch { $failures++; Write-Host "AVISO: permissoes da pasta: $($_.Exception.Message)" -ForegroundColor Yellow }
    } finally {
        # aconteca o que acontecer, o servico volta a rodar
        Write-Host '5/5 Iniciando...'
        if (Get-Task) { Start-Service2 }
    }
    Start-Sleep -Seconds 5
    Show-Status
    Write-Host ''
    if ($failures) {
        Write-Host "Instalado com $failures aviso(s) - veja acima ou em logs\instalar.log." -ForegroundColor Yellow
    } else {
        Write-Host 'Instalado. O servico vai iniciar sozinho a cada boot do Windows (mesmo sem login).' -ForegroundColor Green
    }
}

# Cria uma regra de entrada do grupo Cameras; em caso de erro avisa e devolve 1 (as demais continuam).
function Add-FwRule([hashtable]$Rule) {
    $params = @{ Group = $FwGroup; Direction = 'Inbound'; ErrorAction = 'Stop' }
    foreach ($k in $Rule.Keys) { $params[$k] = $Rule[$k] }
    if ($params.ContainsKey('Profile')) { $params['Profile'] = $params['Profile'] -split ',' }
    try {
        New-NetFirewallRule @params | Out-Null
        Write-Host "  ok: $($Rule.DisplayName)"
        return 0
    } catch {
        Write-Host "  AVISO: falhou '$($Rule.DisplayName)': $($_.Exception.Message)" -ForegroundColor Yellow
        return 1
    }
}

function Uninstall-Service {
    if (Get-Task) {
        Stop-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Confirm:$false
    }
    Stop-OurProcesses
    Remove-FirewallRules
    Remove-Item -LiteralPath $StopFlag -Force -ErrorAction SilentlyContinue
    # atalhos "Cameras" (Area de Trabalho e Menu Iniciar) e o endereco https do Tailscale Serve
    $lnk = [char]0x00E2   # "a" com circunflexo, sem acento no codigo (arquivo precisa ser ASCII)
    foreach ($dir in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
        Remove-Item -LiteralPath (Join-Path $dir "C${lnk}meras.lnk") -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $TsExe) {
        $ErrorActionPreference = 'Continue'
        & $TsExe serve --https=443 off 2>$null | Out-Null
    }
    Write-Host 'Desinstalado: tarefa, regras de firewall, atalhos e endereco https removidos. Os arquivos desta pasta foram mantidos.' -ForegroundColor Green
}

function Get-Urls {
    $p = if ($Port -eq '80') { '' } else { ":$Port" }
    $urls = @("http://localhost$p/  (neste PC)")
    Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
        ForEach-Object { $urls += "http://$($_.IPAddress)$p/  ($($_.InterfaceAlias))" }
    return $urls
}

function Show-Status {
    # Sem administrador o Windows esconde a tarefa e os caminhos dos processos do SYSTEM;
    # por isso o servico tambem e identificado pela porta do painel e pela sessao 0 (servicos).
    $listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
    $svcProc = if ($listener) { Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue } else { $null }
    $t = Get-Task
    if ($t) {
        $i = $t | Get-ScheduledTaskInfo
        $res = switch ($i.LastTaskResult) { 0 { 'ok' } 267009 { 'em execucao' } 267011 { 'ainda nao executou' } default { "codigo $_" } }
        Write-Host ("Tarefa de inicializacao: {0} (ultimo inicio: {1}, resultado: {2})" -f $t.State, $i.LastRunTime, $res)
    } elseif (-not (Test-Admin)) {
        Write-Host 'Tarefa de inicializacao: detalhes so como administrador (o Windows esconde tarefas do SYSTEM)'
    } else {
        Write-Host 'Tarefa de inicializacao: NAO instalada (rode Instalar.cmd)' -ForegroundColor Yellow
    }
    if (Test-Path -LiteralPath $StopFlag) {
        Write-Host 'Servico PARADO pela opcao Parar (volta com a opcao Iniciar ou quando o PC reiniciar)' -ForegroundColor Yellow
    }
    # porta do painel = porteiro (node); o go2rtc fica so em 127.0.0.1
    if ($svcProc -and $svcProc.ProcessName -eq 'node') {
        $modo = if ($svcProc.SessionId -eq 0) { 'como servico (SYSTEM)' } else { 'na sessao do usuario (teste manual, nao e o servico)' }
        Write-Host "Servico: painel (porteiro) rodando $modo na porta $Port, pid $($svcProc.Id)" -ForegroundColor Green
    } elseif ($svcProc) {
        Write-Host "Servico: a porta $Port esta com outro programa ($($svcProc.ProcessName)); rode Instalar.cmd" -ForegroundColor Yellow
    } else {
        Write-Host "Servico: painel NAO esta rodando na porta $Port" -ForegroundColor Red
    }
    $g = @(Get-Process -Name go2rtc -ErrorAction SilentlyContinue | Where-Object SessionId -eq 0)
    if ($g.Count) { Write-Host "Servico: go2rtc rodando, pid $($g[0].Id)" -ForegroundColor Green }
    else { Write-Host 'Servico: go2rtc NAO esta rodando' -ForegroundColor Red }
    $f = @(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Where-Object SessionId -eq 0).Count
    Write-Host ("Processos ffmpeg ativos: {0} (ponte V380 e cameras recodificadas/medicoes)" -f $f)
    $ok = $false
    try { $ok = (Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 }
    catch { if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $ok = $true } }
    if ($ok) { Write-Host "Painel: respondendo na porta $Port" -ForegroundColor Green }
    else { Write-Host "Painel: NAO responde na porta $Port" -ForegroundColor Red }
    Write-Host 'Enderecos do painel:'
    $dnsName = Get-EnvValue 'CAMERAS_DNS_NOME' ''
    if ($dnsName) {
        $p = if ($Port -eq '80') { '' } else { ":$Port" }
        Write-Host "  http://$dnsName$p/  (nome: rede local pelo roteador, Tailscale pelo Split DNS)" -ForegroundColor Cyan
    }
    Get-Urls | ForEach-Object { Write-Host "  $_" }
    if ((Get-EnvValue 'CAMERAS_USER' '') -and (Get-EnvValue 'CAMERAS_PASSWORD' '')) {
        Write-Host ("Login: ativo (CAMERAS_USER / CAMERAS_PASSWORD em {0})" -f (Join-Path $Root '.env'))
    } else {
        Write-Host 'Login: desativado (acesso liberado so na rede local e no Tailscale, pelo firewall)'
    }
    Show-TailscaleStatus
    Show-MonitorStatus
}

function Show-TailscaleStatus {
    $expected = Get-EnvValue 'TAILSCALE_CONTA' ''
    $active = ''
    if (Test-Path -LiteralPath $TsExe) {
        $ErrorActionPreference = 'Continue'   # stderr do tailscale.exe nao vira excecao (PS 5.1)
        try {
            $j = & $TsExe status --json --peers=false 2>$null | Out-String | ConvertFrom-Json
            $state = if ($j.PSObject.Properties['BackendState']) { $j.BackendState } else { '?' }
            if ($j.PSObject.Properties['Self'] -and $j.Self -and $j.PSObject.Properties['User'] -and $j.User) {
                $uid = [string]$j.Self.UserID
                $u = $j.User.PSObject.Properties[$uid]
                if ($uid -and $u) { $active = $u.Value.LoginName }
            }
            if (-not $active) { $active = "(Tailscale $state)" }
        } catch { $active = '(nao foi possivel ler)' }
    } else { $active = '(Tailscale nao instalado)' }
    $rule = Get-NetFirewallRule -Name $TsRule -ErrorAction SilentlyContinue
    Write-Host ''
    if (-not $expected) {
        Write-Host "Tailscale: conta ativa $active; bloqueio por conta DESATIVADO (TAILSCALE_CONTA vazio no .env)"
    } elseif (-not $rule) {
        Write-Host "Tailscale: regra de bloqueio nao existe - rode Instalar.cmd" -ForegroundColor Yellow
    } elseif ([string]$rule.Enabled -eq 'True') {
        Write-Host "Tailscale: painel BLOQUEADO no Tailscale (conta ativa: $active; autorizada: $expected)" -ForegroundColor Yellow
    } else {
        Write-Host "Tailscale: painel liberado no Tailscale (conta ativa: $active)" -ForegroundColor Green
    }
}

function Show-MonitorStatus {
    $f = Join-Path $LogDir 'monitor-status.txt'
    Write-Host ''
    if (Test-Path -LiteralPath $f) {
        Write-Host '== Monitor de cameras ==' -ForegroundColor Cyan
        Get-Content -LiteralPath $f -Encoding UTF8 | ForEach-Object {
            if ($_ -match '\sFALHA\s') { Write-Host $_ -ForegroundColor Yellow }
            elseif ($_ -match '\sOK\s') { Write-Host $_ -ForegroundColor Green }
            else { Write-Host $_ }
        }
    } else {
        Write-Host 'Monitor de cameras: ainda nao fez a primeira verificacao (roda alguns minutos apos iniciar).'
    }
}

function Invoke-CheckNow {
    $f = Join-Path $LogDir 'monitor-status.txt'
    $before = if (Test-Path -LiteralPath $f) { (Get-Item -LiteralPath $f).LastWriteTime } else { [datetime]::MinValue }
    New-Item -ItemType File -Force -Path (Join-Path $Root 'config\verificar-agora') | Out-Null
    Write-Host 'Verificacao pedida ao servico. Aguardando o resultado (ate ~4 min)...'
    $deadline = (Get-Date).AddMinutes(4)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 5
        if ((Test-Path -LiteralPath $f) -and (Get-Item -LiteralPath $f).LastWriteTime -gt $before) { Show-MonitorStatus; return }
        Write-Host '.' -NoNewline
    }
    Write-Host ''
    Write-Host 'Sem resposta do servico. Ele esta rodando? (opcao Status)' -ForegroundColor Yellow
}

function Show-Logs {
    $last = Get-ChildItem -LiteralPath $LogDir -Filter 'cameras-*.log' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $last) { Write-Host 'Nenhum log ainda.'; return }
    Write-Host "== $($last.FullName) (ultimas 40 linhas) =="
    Get-Content -LiteralPath $last.FullName -Encoding UTF8 -Tail 40
}

function Invoke-Action([string]$A) {
    switch ($A) {
        'instalar'    { if (-not (Invoke-Elevated $A)) { Install-Service } }
        'desinstalar' { if (-not (Invoke-Elevated $A)) { Uninstall-Service } }
        'iniciar'     { if (-not (Invoke-Elevated $A)) { Start-Service2; Start-Sleep 4; Show-Status } }
        'parar'       { if (-not (Invoke-Elevated $A)) { Set-Content -LiteralPath $StopFlag -Value (Get-Date -Format s) -Encoding ASCII; Stop-Service2; Write-Host 'Parado (volta com a opcao Iniciar ou quando o PC reiniciar).' } }
        'reiniciar'   { if (-not (Invoke-Elevated $A)) { Stop-Service2; Start-Service2; Start-Sleep 4; Show-Status } }
        'status'      { Show-Status }
        'verificar'   { Invoke-CheckNow }
        'logs'        { Show-Logs }
        'abrir'       { Start-Process "http://localhost:$Port/" }
    }
}

try {
    if ($Acao -eq 'menu') {
        while ($true) {
            Write-Host ''
            Write-Host '===== Cameras =====' -ForegroundColor Cyan
            Write-Host ' 1) Abrir painel      2) Status        3) Ver log'
            Write-Host ' 4) Reiniciar         5) Parar         6) Iniciar'
            Write-Host ' 7) Instalar/atualizar inicio automatico'
            Write-Host ' 8) Desinstalar inicio automatico'
            Write-Host ' 9) Verificar cameras agora (procura as que mudaram de IP)'
            Write-Host ' 0) Sair'
            $c = Read-Host 'Opcao'
            $map = @{ '1' = 'abrir'; '2' = 'status'; '3' = 'logs'; '4' = 'reiniciar'; '5' = 'parar'; '6' = 'iniciar'; '7' = 'instalar'; '8' = 'desinstalar'; '9' = 'verificar' }
            if ($c -eq '0' -or $c -eq '') { break }
            if ($map.ContainsKey($c)) {
                # erro numa opcao nao fecha o menu
                try { Invoke-Action $map[$c] } catch { Write-Host "ERRO: $($_.Exception.Message)" -ForegroundColor Red }
            }
        }
    } else {
        # acoes de administrador ficam registradas em logs\instalar.log (para diagnostico)
        $transcript = $false
        if ($Acao -in 'instalar', 'desinstalar', 'iniciar', 'parar', 'reiniciar' -and (Test-Admin)) {
            try { Start-Transcript -Path (Join-Path $LogDir 'instalar.log') -Force | Out-Null; $transcript = $true } catch {}
        }
        try {
            Invoke-Action $Acao
        } finally {
            if ($transcript) { try { Stop-Transcript | Out-Null } catch {} }
        }
        if (-not $SemPausa -and $Acao -in 'instalar', 'desinstalar', 'iniciar', 'parar', 'reiniciar' -and (Test-Admin) -and $Host.Name -eq 'ConsoleHost') {
            Write-Host ''; Read-Host 'Pressione Enter para fechar' | Out-Null
        }
    }
} catch {
    Write-Host "ERRO: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "  em: $($_.InvocationInfo.PositionMessage)"
    try { Add-Content -LiteralPath (Join-Path $LogDir 'instalar.log') -Value "ERRO: $($_.Exception.Message)`r`n$($_.InvocationInfo.PositionMessage)" } catch {}
    if (-not $SemPausa -and $Host.Name -eq 'ConsoleHost') { Read-Host 'Pressione Enter para fechar' | Out-Null }
    exit 1
}
