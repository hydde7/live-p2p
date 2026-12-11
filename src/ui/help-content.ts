export type HelpBlock =
  | { readonly kind: 'p'; readonly text: string }
  | { readonly kind: 'steps'; readonly items: readonly string[] }
  | { readonly kind: 'list'; readonly items: readonly string[] }
  | { readonly kind: 'note'; readonly text: string }
  | { readonly kind: 'external'; readonly href: string; readonly label: string }
  | { readonly kind: 'see'; readonly anchor: string; readonly label: string };

export interface HelpSection {
  readonly id: string;
  readonly title: string;
  readonly group: 'tutorial' | 'problems';
  readonly blocks: readonly HelpBlock[];
}

export const HELP_GROUPS = { tutorial: 'Primeiros passos', problems: 'Resolver problemas' } as const;

export const HELP_TEXT = {
  title: 'Ajuda',
  seeAlso: 'Veja também: ',
  close: 'Fechar a ajuda',
  contents: 'Assuntos',
  intro: 'Quem transmite e quem assiste precisam estar na mesma rede: o mesmo Wi-Fi, o mesmo cabo ou a mesma VPN (Radmin ou Hamachi).',
} as const;

const OFFICIAL_RADMIN = 'https://www.radmin-vpn.com/';
const OFFICIAL_HAMACHI = 'https://vpn.net/';

export const HELP_SECTIONS: readonly HelpSection[] = [
  {
    id: 'baixar-radmin',
    title: 'Instalar o Radmin VPN',
    group: 'tutorial',
    blocks: [
      { kind: 'p', text: 'Se vocês não estão no mesmo Wi-Fi, o Radmin VPN coloca os PCs numa rede privada. É gratuito e roda no Windows.' },
      { kind: 'steps', items: [
        'Baixe pelo site oficial, no botão «Free Download».',
        'Instale e abra o Radmin VPN em todos os PCs.',
        'Crie uma rede ou entre na de um amigo.',
      ] },
      { kind: 'external', href: OFFICIAL_RADMIN, label: 'Site oficial do Radmin VPN' },
      { kind: 'note', text: 'Baixe só pelo site oficial.' },
    ],
  },
  {
    id: 'criar-rede',
    title: 'Criar ou entrar numa rede',
    group: 'tutorial',
    blocks: [
      { kind: 'p', text: 'Uma pessoa cria a rede e as outras entram nela. Use uma rede de vocês, com senha: as redes públicas do Radmin são abertas para qualquer um.' },
      { kind: 'steps', items: [
        'Quem cria: clique em «Create network» e escolha um nome e uma senha.',
        'Os outros: cliquem em «Join network» e usem o mesmo nome e a mesma senha.',
        'Para testar, clique com o botão direito no PC de um amigo e escolha «Ping».',
        'Volte aqui. As salas da rede aparecem sozinhas na lista.',
      ] },
    ],
  },
  {
    id: 'conexao-direta',
    title: 'Ver se a conexão é direta',
    group: 'tutorial',
    blocks: [
      { kind: 'p', text: 'Quando não consegue ligar dois PCs diretamente, o Radmin passa os dados por um servidor dele e mostra «Relay/TCP». Funciona, mas o ping sobe.' },
      { kind: 'list', items: [
        'No Radmin, veja se algum amigo aparece como Relay/TCP.',
        'Isso costuma vir do provedor de internet. Ter IP público ou trocar de provedor resolve.',
        'Na sala, a aba Diagnóstico mostra o ping de cada pessoa. Acima de 150 ms, o site avisa.',
      ] },
      { kind: 'see', anchor: 'radmin-relay', label: 'Ping alto' },
    ],
  },
  {
    id: 'firewall',
    title: 'Liberar o firewall do Windows',
    group: 'tutorial',
    blocks: [
      { kind: 'p', text: 'O Windows trata toda rede nova como pública e bloqueia conexões. Só mexa nisso se a conexão falhar com o Radmin ligado nos dois PCs.' },
      { kind: 'steps', items: [
        'Abra Configurações, Rede e Internet, e escolha o adaptador do Radmin VPN.',
        'Em «Tipo de perfil de rede», escolha «Rede privada».',
        'Volte aqui e tente de novo.',
      ] },
      { kind: 'note', text: 'Com rede privada, o seu PC fica visível para quem está na mesma rede do Radmin. Use só com gente que você conhece.' },
    ],
  },
  {
    id: 'hamachi',
    title: 'Usar o Hamachi',
    group: 'tutorial',
    blocks: [
      { kind: 'p', text: 'O Hamachi também funciona. Na versão gratuita cabem só 5 PCs por rede. Para mais gente, use o Radmin VPN.' },
      { kind: 'steps', items: [
        'Baixe pelo site oficial, no botão «Download now».',
        'Crie uma rede com nome e senha e passe os dois para os amigos.',
        'Volte aqui. As salas da rede aparecem na lista.',
      ] },
      { kind: 'external', href: OFFICIAL_HAMACHI, label: 'Site oficial do Hamachi' },
    ],
  },
  {
    id: 'navegadores',
    title: 'Navegadores',
    group: 'tutorial',
    blocks: [
      { kind: 'list', items: [
        'Para transmitir: Chrome ou Opera GX, no Windows.',
        'O Firefox também transmite, mas sem som: ele não compartilha o áudio da aba nem da janela.',
        'Para assistir: Chrome, Opera GX, Firefox ou Safari. No iPhone, precisa do iOS 17.1 ou mais novo.',
        'Celular só assiste: o navegador do celular não compartilha a tela. Use o mesmo Wi-Fi de quem transmite.',
        'No Opera GX, se o som da aba não for, desligue o GX Control.',
      ] },
      { kind: 'note', text: 'Deixe o navegador atualizado. Sem aceleração de hardware, a transmissão fica em 480p.' },
    ],
  },
  {
    id: 'microfone',
    title: 'Por que o site pede o microfone?',
    group: 'tutorial',
    blocks: [
      { kind: 'p', text: 'O navegador esconde o seu endereço na rede local até o site ter permissão de microfone. Com esse endereço, os PCs se conectam direto, sem passar por servidor.' },
      { kind: 'list', items: [
        'Nada é gravado. Você entra na sala com o microfone mudo: ninguém ouve você até você abrir o microfone.',
        'Sem a permissão, a lista fica vazia e o convite não conecta.',
      ] },
      { kind: 'steps', items: [
        'Se bloqueou sem querer, clique no cadeado ao lado do endereço do site.',
        'Em Microfone, escolha Permitir.',
        'Recarregue a página. No Firefox, marque «Lembrar esta decisão».',
      ] },
    ],
  },
  {
    id: 'sem-vpn',
    title: 'A lista não acha a minha rede',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'O site só conecta pela rede local (Wi-Fi ou cabo) ou por VPN (Radmin ou Hamachi).' },
      { kind: 'steps', items: [
        'Confira se você está no mesmo Wi-Fi ou na mesma VPN de quem transmite.',
        'Libere o microfone e recarregue a página.',
        'Desligue outras VPNs que estejam ligadas.',
      ] },
      { kind: 'see', anchor: 'microfone', label: 'Por que o site pede o microfone?' },
    ],
  },
  {
    id: 'rota',
    title: 'Conferindo a conexão',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Antes de mandar qualquer coisa, o site confere se a conexão passa pela rede local ou pela VPN. Se o caminho mudar no meio, ele pausa e confere de novo.' },
      { kind: 'p', text: 'Se demorar, veja «Conexão fora da rede» e «Não deu para conferir a conexão».' },
    ],
  },
  {
    id: 'rota-fora-da-vpn',
    title: 'Conexão fora da rede',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'O site só manda dados pela rede local ou pela VPN. Se a conexão tentar sair pela internet, ele bloqueia.' },
      { kind: 'steps', items: [
        'Veja se você e quem transmite estão no mesmo Wi-Fi, ou se aparecem online na mesma VPN.',
        'Wi-Fi de visitantes costuma isolar os aparelhos. Use a rede principal.',
        'Se ainda falhar com a VPN ligada, veja «Liberar o firewall do Windows».',
      ] },
      { kind: 'see', anchor: 'firewall', label: 'Liberar o firewall do Windows' },
    ],
  },
  {
    id: 'rota-nao-verificavel',
    title: 'Não deu para conferir a conexão',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Se o navegador esconde o endereço do outro lado, o site não consegue confirmar que a conexão é local e bloqueia por segurança.' },
      { kind: 'steps', items: ['Libere o microfone nos dois PCs.', 'Saia da sala e entre de novo.'] },
      { kind: 'see', anchor: 'microfone', label: 'Por que o site pede o microfone?' },
    ],
  },
  {
    id: 'radmin-relay',
    title: 'Ping alto',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Acima de 150 ms o site avisa. Na mesma VPN, o normal é bem menos. Quase sempre é o Radmin passando por servidor (Relay/TCP).' },
      { kind: 'list', items: [
        'No Radmin, veja se a pessoa aparece como Relay/TCP.',
        'Ter IP público ou trocar de provedor costuma resolver.',
        'Enquanto isso, use a qualidade 480p ou Automática.',
      ] },
      { kind: 'see', anchor: 'conexao-direta', label: 'Ver se a conexão é direta' },
    ],
  },
  {
    id: 'servidores-de-encontro',
    title: 'Por que precisa de internet?',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Para dois navegadores se acharem, o site troca uma mensagem curta e cifrada por servidores públicos (Nostr). Depois disso, vídeo, chat e voz vão direto entre os PCs e não passam por esses servidores.' },
      { kind: 'steps', items: [
        'Confira a internet e se a rede, uma extensão ou o antivírus bloqueou o WebSocket dos relays.',
        'Abra Relays Nostr no rodapé para trocar os servidores ou restaurar os padrões. Os dois lados precisam de ao menos um relay em comum.',
        'Se a falha for de conexão direta (WebRTC), confira o Wi-Fi ou a VPN de ambos. Trocar os relays não corrige a rota privada.',
      ] },
    ],
  },
  {
    id: 'sala-nao-encontrada',
    title: 'Sala não encontrada',
    group: 'problems',
    blocks: [
      { kind: 'list', items: [
        'Copie o link ou o código inteiro. Convites antigos de 12 caracteres não funcionam: peça um novo.',
        'Se recebeu só o código e a sala tem senha, informe também a senha.',
        'Veja se quem transmite ainda está na sala e na mesma rede.',
        'Libere o microfone antes de entrar.',
      ] },
      { kind: 'see', anchor: 'microfone', label: 'Por que o site pede o microfone?' },
    ],
  },
  {
    id: 'sala-cheia',
    title: 'Sala cheia',
    group: 'problems',
    blocks: [{ kind: 'p', text: 'Cada sala aceita até 32 pessoas. Espere alguém sair ou peça para abrirem outra sala.' }],
  },
  {
    id: 'atualizar-pagina',
    title: 'Versões diferentes',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'A sua página está numa versão diferente da sala. Recarregue com Ctrl+F5 e entre de novo. Quem transmite também precisa recarregar.' },
    ],
  },
  {
    id: 'compartilhar-aba',
    title: 'Compartilhar aba ou janela',
    group: 'problems',
    blocks: [
      { kind: 'steps', items: [
        'Clique em «Compartilhar aba ou janela».',
        'Escolha a aba ou a janela do jogo.',
        'Se for uma aba, marque «Compartilhar áudio da aba».',
        'Se for uma janela, marque o áudio que o seletor oferecer.',
      ] },
      { kind: 'list', items: [
        'No Firefox, escolha uma janela e não a tela inteira. O som não vai junto.',
        'Fechar o seletor ou clicar em Cancelar conta como recusa. É só clicar de novo.',
        'A aba compartilhada fica muda no seu PC. Você ouve pela sala, junto com todo mundo.',
        'Parar de compartilhar não fecha a sala. Você continua como host.',
      ] },
      { kind: 'see', anchor: 'audio-da-aba', label: 'Transmissão sem som' },
    ],
  },
  {
    id: 'audio-da-aba',
    title: 'Transmissão sem som',
    group: 'problems',
    blocks: [
      { kind: 'list', items: [
        'Em abas, marque «Compartilhar áudio da aba».',
        'Em janelas, a sala pede só o som da janela, para o Discord e outros programas não vazarem. Depende do navegador: precisa de um Chrome recente.',
        'Se o seletor não oferecer áudio para a janela, desmarque «Enviar só o som da janela» e compartilhe de novo. Aí vai todo o som do PC.',
        'Com o som de uma janela, o player da sala fica mudo no seu PC para o som não dobrar.',
        'No Firefox, o som nunca vai junto. Para transmitir com som, use o Chrome ou o Opera GX.',
        'No Opera GX, confira o GX Control.',
      ] },
    ],
  },
  {
    id: 'codificador',
    title: 'O codificador parou',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'O codificador transforma a aba ou janela no vídeo da sala. Quando ele falha, a transmissão para ou cai de qualidade.' },
      { kind: 'list', items: [
        'Com «Baixar a qualidade se o codificador falhar» ligado ao criar a sala, a transmissão continua numa qualidade menor.',
        'Desligado, a transmissão para. Clique em «Compartilhar aba ou janela» de novo.',
        'Na aba Diagnóstico, o aviso mostra o detalhe técnico do erro. Mande esse texto quando for pedir ajuda.',
      ] },
      { kind: 'steps', items: [
        'Crie a sala com uma qualidade máxima menor.',
        'Atualize o navegador e o driver da placa de vídeo.',
      ] },
      { kind: 'see', anchor: 'aceleracao-de-hardware', label: 'Aceleração de hardware' },
    ],
  },
  {
    id: 'aceleracao-de-hardware',
    title: 'Aceleração de hardware',
    group: 'problems',
    blocks: [
      { kind: 'p', text: '720p e 1080p precisam de aceleração de hardware. Sem ela, a sala fica em 480p.' },
      { kind: 'steps', items: [
        'Nas configurações do navegador, abra Sistema.',
        'Ative «Usar aceleração gráfica sempre que estiver disponível» e reinicie o navegador.',
        'Se não resolver, atualize o driver da placa de vídeo.',
      ] },
    ],
  },
  {
    id: 'codec',
    title: 'O vídeo não toca',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Chrome, Opera GX, Firefox e Safari atualizados tocam o vídeo da sala.' },
      { kind: 'steps', items: [
        'Atualize o navegador. No iPhone, atualize o iOS.',
        'Se usa um Chromium sem codecs de vídeo, instale o Chrome ou o Opera GX.',
      ] },
      { kind: 'see', anchor: 'navegadores', label: 'Navegadores' },
    ],
  },
  {
    id: 'travadas',
    title: 'Vídeo travando',
    group: 'problems',
    blocks: [
      { kind: 'list', items: [
        'Mude a qualidade para Automática ou 480p.',
        'Feche downloads e outros vídeos.',
        'Quem transmite pode aumentar o «Atraso extra», 0,5 s por vez, para dar folga à rede.',
        'O ping e o buffer de cada um aparecem na aba Diagnóstico.',
      ] },
    ],
  },
  {
    id: 'conexao-lenta',
    title: 'Conexão lenta',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Na sala, quem assiste também repassa o vídeo para outros. Se alguém não dá conta de repassar, partes do vídeo são puladas.' },
      { kind: 'list', items: [
        'Quem transmite pode escolher 480p ao criar a sala.',
        'Quem tem upload fraco passa a só receber, sem repassar.',
        'Veja o ping de cada um na aba Diagnóstico.',
      ] },
    ],
  },
  {
    id: 'sincronia',
    title: 'Vídeo fora de sincronia',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Todo mundo assiste no mesmo instante que o host. O player acelera ou freia um pouco para acompanhar, e pula se ficar mais de meio segundo fora.' },
      { kind: 'list', items: [
        'Logo depois de entrar, espere alguns segundos.',
        'A diferença de cada um aparece na aba Diagnóstico.',
      ] },
    ],
  },
  {
    id: 'troca-de-host',
    title: 'Troca de host',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Se o host sai, a próxima pessoa da fila assume. Quem está de reserva vem primeiro.' },
      { kind: 'list', items: [
        'O vídeo pode pular alguns segundos na troca.',
        'Para escolher quem assume, use «Passar host» na aba Pessoas.',
        'Para ser o próximo da fila, use «Ser reserva». Não precisa compartilhar nada.',
        'Para assumir sem pausa, quem é reserva pode usar «Deixar a tela pronta».',
        'Com «Permitir que outra pessoa tome o host» ligado, qualquer pessoa que consiga transmitir usa «Tomar o host». Depois de uma troca, é preciso esperar alguns segundos para tomar de novo.',
      ] },
    ],
  },
  {
    id: 'rede-dividida',
    title: 'Parte da sala caiu',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Se a sala se divide, só o lado com mais gente continua. O outro pausa, para não existirem dois hosts. Quando a rede volta, a transmissão volta.' },
      { kind: 'see', anchor: 'retomar-sala', label: 'Retomar a sala' },
    ],
  },
  {
    id: 'retomar-sala',
    title: 'Retomar a sala',
    group: 'problems',
    blocks: [
      { kind: 'p', text: 'Se os outros saíram de verdade e a sala ficou parada, o botão «Retomar a sala» aparece depois de alguns segundos.' },
      { kind: 'note', text: 'Se os outros ainda estiverem lá, podem surgir dois hosts até a rede voltar.' },
    ],
  },
];

export const HELP_ANCHORS: readonly string[] = HELP_SECTIONS.map((section) => section.id);
