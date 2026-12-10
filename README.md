<p align="center">
  <a href="https://livep2p.hydde.dev/">
    <img src="docs/banner.svg" alt="live-p2p: compartilhe uma aba ou um jogo com os amigos, direto entre os PCs, pela rede local ou VPN" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://livep2p.hydde.dev/"><img alt="Abrir livep2p.hydde.dev" src="https://img.shields.io/badge/abrir-livep2p.hydde.dev-a970ff?style=for-the-badge&labelColor=0b0c0f"></a>
  <img alt="WebRTC direto" src="https://img.shields.io/badge/WebRTC-direto-a970ff?style=for-the-badge&logo=webrtc&logoColor=a970ff&labelColor=0b0c0f">
  <img alt="Sem cadastro" src="https://img.shields.io/badge/cadastro-nenhum-f3f4f6?style=for-the-badge&labelColor=0b0c0f">
  <img alt="Até 32 pessoas por sala" src="https://img.shields.io/badge/sala-at%C3%A9%2032%20pessoas-f3f4f6?style=for-the-badge&labelColor=0b0c0f">
</p>

<p align="center">
  Transmita uma aba do navegador ou a janela de um jogo para os amigos.<br>
  O vídeo, a voz e o chat vão <b>direto de um PC para o outro</b>, sem servidor no meio.
</p>

---

## Como funciona

<p align="center">
  <img src="docs/como-funciona.svg" alt="Os navegadores se encontram por servidores públicos e depois trocam vídeo, voz e chat direto pela rede local ou VPN" width="100%">
</p>

1. **Encontro.** Os navegadores trocam uma mensagem curta e cifrada por servidores públicos [Nostr](https://nostr.com/), só para descobrir como se conectar.
2. **Conferência.** Antes de mandar qualquer dado, o site confere que a conexão passa pela rede local ou pela VPN. Se o caminho sair para a internet, ele bloqueia.
3. **Transmissão.** O host manda o vídeo para alguns amigos, que repassam para os outros. Assim ninguém fica sobrecarregado e a sala aguenta até 32 pessoas.

## Por que é seguro

<p align="center">
  <img src="docs/p2p-vs-servidor.svg" alt="Num streaming comum o vídeo passa por um servidor de outra empresa; no live-p2p ele vai direto e não sai da rede" width="100%">
</p>

| O quê | Por onde passa | Quem vê |
| --- | --- | --- |
| Vídeo, voz e chat | Direto entre os PCs, pela rede local ou VPN | Só quem está na sala |
| Mensagem de encontro | Servidores Nostr públicos | Ninguém consegue ler: vai cifrada, e o código da sala vira um hash |
| Seu apelido | Cookie e armazenamento do seu navegador | Só quem está na sala |
| Senha da sala | Dentro do link, depois do `#` | Nenhum servidor: o navegador não envia essa parte |

- **Não existe servidor de vídeo.** A conexão é criada sem STUN e sem TURN. Se o único caminho for pela internet, ela simplesmente não abre.
- **Tudo cifrado.** O tráfego entre os PCs é cifrado pelo próprio WebRTC (DTLS). As mensagens de encontro usam AES-256-GCM com uma chave tirada do código e da senha da sala.
- **Nome da sala e apelido só depois da conferência.** Na busca de salas, o host só se anuncia depois de confirmar que a conexão é local.
- **Sem conta, sem banco de dados.** O site é só um conjunto de arquivos estáticos. Nada fica guardado em servidor.
- **Microfone desligado.** A permissão serve para o navegador revelar o seu endereço na rede local. O microfone só liga quando você clica em **Ligar a voz**.
- **Senha fora do endereço.** Depois de ler o convite, o site apaga a senha da barra de endereço e do histórico.

## Como usar

1. Abra **[livep2p.hydde.dev](https://livep2p.hydde.dev/)** e diga como quer ser chamado.
2. Clique em **Permitir microfone** para a lista encontrar as salas da sua rede.
3. **Para transmitir:** use **Criar sala** e depois **Compartilhar aba ou janela**. Se for uma aba, marque **Compartilhar áudio da aba**.
4. **Para assistir:** escolha a sala na lista ou cole o link em **Entrar com convite**.

Não estão no mesmo Wi-Fi? Instalem o [Radmin VPN](https://www.radmin-vpn.com/) ou o [Hamachi](https://vpn.net/) e entrem na mesma rede. A ajuda do site explica o passo a passo.

| Navegador | Transmitir | Assistir |
| --- | :---: | :---: |
| Chrome (Windows) | ✅ | ✅ |
| Opera GX (Windows) | ✅ | ✅ |
| Firefox | ⚠️ só vídeo, sem som | ✅ |
| Safari (Mac) | ❌ | ✅ |
| iPhone (iOS 17.1 ou mais novo) | ❌ | ✅ |
| Android (Chrome) | ❌ | ✅ |

- O Firefox não compartilha o áudio da aba nem da janela, então a transmissão sai sem som.
- O navegador do celular não compartilha a tela, então o celular só assiste. Use o mesmo Wi-Fi de quem transmite.
- O suporte a Safari, iPhone e Android é novo e ainda está em teste.

A qualidade vai de 480p a 1080p, conforme a aceleração de hardware de quem transmite. Se o codificador falhar, a transmissão pode cair para uma qualidade menor em vez de parar: a opção fica em **Criar sala**.

## Desenvolvimento

Use a versão de Node.js de [`.node-version`](.node-version):

```sh
npm ci
npm run dev       # servidor local
npm run build     # verifica os tipos e gera dist/
npm run preview   # serve o build
```

Para testar a captura entre máquinas, sirva a página por HTTPS.

| Pasta | O que tem |
| --- | --- |
| [`src/net/`](src/net/) | Conexões WebRTC, conferência de rota e convites |
| [`src/discovery/`](src/discovery/) | Busca de salas na rede |
| [`src/media/`](src/media/) | Captura, codificação e reprodução |
| [`src/session/`](src/session/) | Sala: junta rede, mídia e escolha de host |
| [`src/ui/`](src/ui/) e [`src/styles/`](src/styles/) | Interface |

## Publicação

O [workflow do GitHub Actions](.github/workflows/pages.yml) faz o build nos PRs para `master`. Quando um commit entra em `master`, ele publica o `dist/` no Cloudflare Pages pelo Wrangler.

Para configurar o deploy, adicione os secrets `CLOUDFLARE_API_TOKEN` e `CLOUDFLARE_ACCOUNT_ID` e a variável `CLOUDFLARE_PAGES_PROJECT` com o nome do projeto no Pages. A branch de produção do Pages deve ser `master`, e o domínio é `livep2p.hydde.dev`.

## Licença

Código aberto sob a [Apache License 2.0](LICENSE): qualquer pessoa pode usar, copiar, modificar e distribuir, inclusive para fins comerciais, desde que mantenha o aviso de licença. As fontes têm [licenças próprias](public/fonts/) (SIL Open Font License).
