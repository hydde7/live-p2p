<p align="center">
  <a href="https://livep2p.hydde.dev/">
    <img src="docs/banner.svg" alt="live-p2p: compartilhe uma aba ou um jogo com os amigos, direto entre os PCs, pela rede local ou VPN" width="100%">
  </a>
</p>

<p align="center">
  <b>Transmita uma aba ou um jogo para os amigos, direto de PC para PC.</b><br>
  Sem servidor de vídeo, sem cadastro e sem instalar nada.
</p>

<p align="center">
  <a href="https://livep2p.hydde.dev/"><img alt="Abrir livep2p.hydde.dev" src="https://img.shields.io/badge/abrir-livep2p.hydde.dev-a970ff?style=for-the-badge&labelColor=0b0c0f"></a>
  <img alt="WebRTC direto" src="https://img.shields.io/badge/WebRTC-direto-a970ff?style=for-the-badge&logo=webrtc&logoColor=a970ff&labelColor=0b0c0f">
  <img alt="Até 32 pessoas por sala" src="https://img.shields.io/badge/sala-at%C3%A9%2032%20pessoas-f3f4f6?style=for-the-badge&labelColor=0b0c0f">
  <a href="LICENSE"><img alt="Licença Apache 2.0" src="https://img.shields.io/badge/licen%C3%A7a-Apache%202.0-f3f4f6?style=for-the-badge&labelColor=0b0c0f"></a>
</p>

<p align="center">
  <a href="https://livep2p.hydde.dev/"><b>Abrir o site</b></a> ·
  <a href="#como-funciona">Como funciona</a> ·
  <a href="#como-usar">Como usar</a> ·
  <a href="#desenvolvimento">Desenvolvimento</a> ·
  <a href="#contribuindo">Contribuindo</a> ·
  <a href="README.en.md">English</a>
</p>

---

<table>
  <tr>
    <td width="33%" valign="top">
      <b>🔒 Direto entre os PCs</b><br>
      Vídeo, voz e chat vão pela rede local ou VPN e nunca passam por um servidor.
    </td>
    <td width="33%" valign="top">
      <b>👥 Até 32 pessoas</b><br>
      Quem assiste repassa o vídeo para os outros, então o host não fica sobrecarregado.
    </td>
    <td width="33%" valign="top">
      <b>🎮 Aba ou jogo</b><br>
      Compartilhe uma aba com som ou a janela de um jogo, de 480p a 1080p.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <b>🎙️ Voz e chat</b><br>
      Converse com a sala sem abrir outro aplicativo.
    </td>
    <td width="33%" valign="top">
      <b>📡 Salas na rede</b><br>
      A lista mostra as salas abertas na sua rede, sem precisar trocar link.
    </td>
    <td width="33%" valign="top">
      <b>✨ Sem cadastro</b><br>
      É só abrir o site, escolher um apelido e entrar.
    </td>
  </tr>
</table>

## Como funciona

<p align="center">
  <img src="docs/como-funciona.svg" alt="Os navegadores se encontram por servidores públicos e depois trocam vídeo, voz e chat direto pela rede local ou VPN" width="100%">
</p>

1. **Encontro.** Os navegadores trocam uma mensagem curta e cifrada por relays públicos [Nostr](https://nostr.com/), só para descobrir como se conectar.
2. **Verificação.** Antes de mandar qualquer dado, cada lado confere que a conexão passa pela rede local ou pela VPN. Se o caminho sair pela internet, a conexão é bloqueada.
3. **Transmissão.** O host manda o vídeo para alguns amigos, que repassam para os outros.

### Por que é seguro

<p align="center">
  <img src="docs/p2p-vs-servidor.svg" alt="Num streaming comum o vídeo passa por um servidor de outra empresa; no live-p2p ele vai direto e não sai da rede" width="100%">
</p>

| O quê | Por onde passa | Quem vê |
| --- | --- | --- |
| Vídeo, voz e chat | Direto entre os PCs, pela rede local ou VPN | Só quem está na sala |
| Mensagem de encontro | Relays Nostr públicos | Ninguém lê o conteúdo: ela vai cifrada |
| Senha da sala | No link, depois do `#` | Nenhum servidor: o navegador não envia essa parte |

- **Sem servidor de vídeo.** A conexão é criada sem STUN e sem TURN. Se o único caminho for pela internet, ela não abre.
- **Tudo cifrado.** Entre os PCs, o WebRTC cifra tudo com DTLS. A mensagem de encontro usa AES-256-GCM.
- **Microfone desligado.** A permissão só serve para o navegador revelar o seu endereço na rede local. A voz só liga quando você clica em **Ligar a voz**.

## Como usar

<p align="center">
  <img src="docs/como-usar.svg" alt="Três passos: libere o microfone, crie a sala e chame os amigos" width="100%">
</p>

1. Abra **[livep2p.hydde.dev](https://livep2p.hydde.dev/)**, escolha um apelido e clique em **Permitir microfone**.
2. **Para transmitir:** clique em **Criar sala** e depois em **Compartilhar aba ou janela**. Se for uma aba, marque **Compartilhar áudio da aba**.
3. **Para assistir:** escolha a sala na lista ou cole o link em **Entrar com convite**.

<details>
<summary><b>Não estão no mesmo Wi-Fi?</b></summary>
<br>

Instalem o [Radmin VPN](https://www.radmin-vpn.com/) ou o [Hamachi](https://vpn.net/) e entrem na mesma rede. A ajuda do site explica o passo a passo.

</details>

### Navegadores

| Navegador | Transmitir | Assistir |
| --- | :---: | :---: |
| Chrome (Windows) | ✅ | ✅ |
| Opera GX (Windows) | ✅ | ✅ |
| Firefox | ⚠️ só vídeo, sem som | ✅ |
| Safari (Mac) | ❌ | ✅ |
| iPhone (iOS 17.1 ou mais novo) | ❌ | ✅ |
| Android (Chrome) | ❌ | ✅ |

O navegador do celular não compartilha a tela, então o celular só assiste.

## Desenvolvimento

Requer o Node.js da versão em [`.node-version`](.node-version).

```sh
npm ci
npm run dev       # servidor local
npm run build     # verifica os tipos e gera dist/
npm run preview   # serve o build
```

Para testar entre duas máquinas, sirva a página por HTTPS.

### Estrutura

```text
src/
├── contracts.ts   tipos, limites e protocolo
├── net/           WebRTC, verificação de rota e convites
├── discovery/     busca de salas na rede
├── session/       a sala: junta rede, mídia e host
├── host/          eleição do host
├── tree/          distribuição do vídeo em árvore
├── media/         captura, codificação e reprodução
├── sync/          sincronização de relógio
├── social/        chat e voz
├── ui/            interface
└── styles/        estilos
```

<details>
<summary><b>Publicar o seu próprio deploy</b></summary>
<br>

O [workflow](.github/workflows/pages.yml) faz o build de todo PR para `master` e publica o `dist/` no Cloudflare Pages quando um commit entra em `master`.

No repositório, configure os secrets `CLOUDFLARE_API_TOKEN` e `CLOUDFLARE_ACCOUNT_ID` e a variável `CLOUDFLARE_PAGES_PROJECT` com o nome do projeto no Pages. A branch de produção do Pages deve ser `master`.

</details>

## Contribuindo

Contribuições são bem-vindas: relatos de bugs, ideias e pull requests.

### Reportar um bug

Abra uma [issue](https://github.com/hydde7/live-p2p/issues) com:

- o navegador e o sistema de quem transmite e de quem assiste;
- a rede usada (mesmo Wi-Fi, Radmin ou Hamachi);
- a mensagem que o site mostrou e os passos para reproduzir.

### Reportar uma falha de segurança

Não abra uma issue pública. Use o [relato privado de vulnerabilidade](https://github.com/hydde7/live-p2p/security/advisories/new) do GitHub.

### Enviar um pull request

1. Para mudanças grandes, abra uma issue antes para discutir a ideia.
2. Faça um fork e crie uma branch a partir de `master`.
3. Siga o estilo do código existente e evite novas dependências sem discutir antes.
4. Rode `npm run build` antes de abrir o PR. Ele precisa passar sem erros.
5. Escreva as mensagens de commit no formato `(tipo): Descrição`, em inglês, por exemplo `(fix): Retry relay connection`.
6. No PR, descreva o que mudou e como você testou, incluindo navegadores e tipo de rede.

| Tipo | Quando usar |
| --- | --- |
| `feat` | Funcionalidade nova |
| `fix` | Correção de bug |
| `docs` | Documentação |
| `build` | Build e configuração do site |
| `ci` | Workflows do GitHub Actions |
| `chore` | Manutenção, versões e dependências |

Ao contribuir, você concorda que a sua contribuição é licenciada sob a Apache License 2.0.

## Licença

Código aberto sob a [Apache License 2.0](LICENSE). As fontes têm [licenças próprias](public/fonts/) (SIL Open Font License).

---

<p align="center">
  <sub>Feito para assistir junto com os amigos, sem ninguém no meio.</sub>
</p>
