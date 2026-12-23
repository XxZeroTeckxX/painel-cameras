# Painel de câmeras

[![Testes](https://github.com/XxZeroTeckxX/painel-cameras/actions/workflows/testes.yml/badge.svg?branch=main)](https://github.com/XxZeroTeckxX/painel-cameras/actions/workflows/testes.yml)
[![Varredura de segredos](https://github.com/XxZeroTeckxX/painel-cameras/actions/workflows/segredos.yml/badge.svg?branch=main)](https://github.com/XxZeroTeckxX/painel-cameras/actions/workflows/segredos.yml)
[![Versão](https://img.shields.io/github/v/release/XxZeroTeckxX/painel-cameras?label=vers%C3%A3o&color=blue)](https://github.com/XxZeroTeckxX/painel-cameras/releases/latest)
![Node.js 22 ou mais novo](https://img.shields.io/badge/Node.js-22%2B-5FA04E?logo=nodedotjs&logoColor=white)
![Sem dependências do npm](https://img.shields.io/badge/depend%C3%AAncias-nenhuma-brightgreen)

Um painel ao vivo que reúne câmeras de marcas e protocolos diferentes na mesma tela. Abre no
navegador do computador, da TV e do celular, e pode ser instalado como aplicativo.

![Painel com seis câmeras de exemplo ao vivo](docs/telas/painel.png)

## O que ele faz

- **Une câmeras que não conversam entre si:** RTSP em H.264 e H.265, e câmeras V380, que usam um
  protocolo próprio e não oferecem RTSP.
- **Vídeo em tempo real no navegador:** WebRTC, com MSE e HLS como alternativas, sem instalar nada.
- **Qualidade certa para cada tela:** o computador central recebe a resolução original, e celular e
  TV recebem uma versão leve em 720p. A conversão usa a placa de vídeo.
- **Se recupera sozinho:** mede cada câmera de hora em hora e, quando uma muda de endereço na rede,
  encontra o novo e atualiza a configuração.
- **Organiza a tela pelo desempenho:** as câmeras mais fluidas ficam nas linhas maiores, e o layout
  aproveita todo o espaço disponível.
- **Acesso remoto privado:** funciona fora de casa pelo Tailscale, liberado só para a conta
  autorizada, com HTTPS e certificado renovado automaticamente.
- **Imagem ajustada ao horário:** cada câmera recebe um filtro de dia ou de noite, escolhido pela
  própria imagem.

| Celular                                                                                      | Modo claro                                                                   |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| <img src="docs/telas/celular.png" alt="Painel no celular, uma câmera por linha" width="230"> | <img src="docs/telas/modo-claro.png" alt="Painel no modo claro" width="560"> |

As telas mostram o painel real com cenas ilustradas, geradas por código. Nenhuma imagem é de uma
câmera de verdade.

## Como funciona

```mermaid
flowchart LR
  A[Câmeras RTSP<br/>H.264 e H.265] --> G[go2rtc + FFmpeg<br/>conversão por GPU]
  V[Câmera V380] --> P[Ponte V380<br/>Node.js]
  P --> G
  G -- só em 127.0.0.1 --> X[Porteiro<br/>Node.js]
  X --> N[Navegador, TV e celular]
  M[Monitor] -- mede e reencontra --> A
  T[Guarda do Tailscale] -- libera ou bloqueia --> X
```

| Parte                  | O que resolve                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `v380/v380-bridge.js`  | Fala o protocolo da V380: login com AES, remontagem dos quadros e relógio da câmera  |
| `service/proxy.js`     | Único ponto de entrada: só entrega o painel e as câmeras cadastradas                 |
| `service/monitor.js`   | Mede quadros por segundo e tempo de abertura, e reencontra câmeras que mudaram de IP |
| `service/vizinhos.js`  | Ajuda o Windows a achar câmeras que deixam de responder à busca da rede              |
| `service/tailscale.js` | Mantém o firewall fechado para o Tailscale até confirmar a conta autorizada          |
| `service/tls.js`       | Obtém e renova o certificado HTTPS                                                   |
| `service/dns.js`       | Responde pelo nome do painel para quem está fora da rede local                       |
| `service/launcher.js`  | Supervisiona tudo: reinício progressivo, registros diários e troca de rede           |
| `www/`                 | Interface em JavaScript puro, instalável como aplicativo                             |

Todo o serviço usa só a biblioteca padrão do Node.js, sem nenhum pacote do npm.

## Segurança

- A API do go2rtc nunca fica exposta na rede: ela escuta só no próprio computador.
- O porteiro repassa apenas o identificador da câmera. Endereços, fontes e rotas de administração
  são recusados.
- O cabeçalho `Host` é conferido em todo pedido, o que protege contra DNS rebinding.
- O túnel de vídeo só abre depois que o servidor aceita a conexão.
- Na dúvida sobre a conta do Tailscale, o acesso remoto fica bloqueado.
- As senhas ficam só no arquivo `.env`, fora do repositório e protegido pelas permissões do Windows.

Para relatar uma falha em particular, veja [SECURITY.md](SECURITY.md).

## Testes

```bash
npm test
```

Os testes usam rede e comandos simulados, então rodam em qualquer sistema com Node.js 22 ou mais
novo, sem câmera e sem Tailscale. A cada mudança, o GitHub roda tudo no Windows e no Linux.

## Instalar

O painel roda como serviço em um computador com Windows. As conversões por GPU usam uma placa NVIDIA.

1. Coloque em `bin/` os executáveis `node.exe`, `go2rtc.exe`, `ffmpeg.exe` e `ffprobe.exe`, baixados
   dos sites oficiais.
2. Copie os exemplos e preencha com os dados das suas câmeras:
   - `.env.example` para `.env`
   - `config/go2rtc.example.yaml` para `config/go2rtc.yaml`
   - `config/monitor.example.json` para `config/monitor.json`
   - `www/cameras.example.json` para `www/cameras.json`
3. Rode `Instalar.cmd`. Ele cria a tarefa que inicia com o Windows, as regras de firewall e as
   permissões da pasta.
4. Abra `http://localhost`. O `Gerenciar.cmd` mostra o status, os registros e as demais opções.

## Licença

Código publicado para avaliação técnica. Todos os direitos reservados: veja [LICENSE](LICENSE). Os
componentes de outros autores estão em [LICENCAS-DE-TERCEIROS.md](LICENCAS-DE-TERCEIROS.md).
