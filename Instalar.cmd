@echo off
rem Instala o inicio automatico do painel de cameras (pede permissao de administrador)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Gerenciar.ps1" -Acao instalar
