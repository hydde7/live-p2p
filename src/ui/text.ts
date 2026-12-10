import { DIAGNOSTICS, ROOM_LIMITS, TRYSTERO, type DiagnosticCode, type InviteError } from '../contracts';
import { plural } from './format';

export const HOME_TEXT = {
  skipToList: 'Pular para a lista de salas',
  nickname: { label: 'Você', change: 'Trocar', none: 'sem apelido' },
  nicknameDialog: {
    title: 'Como quer ser chamado?',
    hint: 'É o nome que os outros veem na sala e no chat. Fica salvo neste navegador.',
    label: 'Apelido',
    save: 'Salvar',
    error: 'Escreva um apelido.',
  },
  list: {
    title: 'Salas na sua rede',
    listLabel: 'Salas encontradas na sua rede',
    join: 'Entrar na sala',
    refresh: 'Atualizar',
    host: 'host',
    viewers: 'assistindo',
    measuring: 'medindo',
    noRoute: 'sem rota',
    lockedLabel: 'Sala com senha',
    selectFirst: 'Escolha uma sala na lista para entrar.',
    routes: { lan: 'Rede local', radmin: 'Radmin', hamachi: 'Hamachi' },
  },
  passwordDialog: {
    title: 'Sala com senha',
    label: 'Senha da sala',
    join: 'Entrar',
    cancel: 'Cancelar',
    error: 'Digite a senha da sala.',
  },
  host: {
    title: 'Criar sala',
    nameLabel: 'Nome da sala',
    namePlaceholder: 'Noite de jogo',
    nameError: 'Dê um nome para a sala.',
    passwordLabel: 'Senha da sala (opcional)',
    showPassword: 'Mostrar senha',
    hidePassword: 'Esconder senha',
    listedLabel: 'Mostrar na lista de salas',
    listedHint: 'Quem está na mesma rede vê a sala na lista. Desmarcado, só entra quem tiver o convite.',
    qualityLegend: 'Qualidade máxima',
    qualities: { '1080p': '1080p · 6 Mbps', '720p': '720p · 3 Mbps', '480p': '480p · 1,2 Mbps' },
    lowerQualityLabel: 'Baixar a qualidade se o codificador falhar',
    lowerQualityHint: 'Ligado, a transmissão continua numa qualidade menor. Desligado, ela para e você compartilha de novo.',
    submit: 'Criar sala',
    cannotHostTitle: 'Este navegador só assiste.',
    cannotHostBody: 'Para transmitir, use o Chrome, o Opera GX ou o Firefox no computador.',
    cannotHostHelp: 'Navegadores suportados',
  },
  direct: {
    title: 'Entrar com convite',
    inviteLabel: 'Link ou código do convite',
    invitePlaceholder: 'Cole o link ou o código',
    passwordLabel: 'Senha (se houver)',
    submit: 'Entrar',
  },
  footer: {
    radmin: 'Radmin VPN',
    hamachi: 'Hamachi',
    browsers: 'Navegadores',
    relays: 'Relays Nostr',
    help: 'Ajuda',
  },
  relays: {
    title: 'Relays Nostr',
    label: 'Endereços dos servidores de encontro',
    hint: `Use até ${TRYSTERO.maxRelayUrls} endereços wss://, um por linha. Quem cria e quem entra precisam ter ao menos um servidor em comum.`,
    save: 'Salvar',
    reset: 'Restaurar padrões',
    cancel: 'Cancelar',
    invalid: 'Confira a lista: use endereços wss:// sem credenciais, parâmetros ou fragmentos.',
    updated: 'Relays atualizados.',
    temporary: 'Os relays foram alterados nesta aba, mas não puderam ser salvos neste navegador.',
    unavailable: 'Não foi possível abrir as configurações dos relays. Recarregue a página e tente de novo.',
  },
  joining: {
    titleJoin: 'Entrando na sala',
    titleHost: 'Abrindo a sala',
    working: 'Conectando…',
    cancel: 'Cancelar',
  },
  failure: {
    title: 'Não foi possível abrir a sala.',
    helpLink: 'Ver ajuda',
    dismiss: 'Fechar aviso',
    closedFailed: 'A conexão com a sala caiu.',
    closedKicked: 'Você saiu da sala.',
  },
} as const;

export const MICROPHONE_TEXT = {
  title: 'Libere o microfone',
  why: 'Sem essa permissão, o navegador esconde o seu endereço na rede e as salas não aparecem.',
  privacy: 'Nada é gravado. Você entra na sala com o microfone mudo: ninguém ouve você até você abrir o microfone.',
  allow: 'Permitir microfone',
  later: 'Agora não',
  more: 'Entender melhor',
  deniedTitle: 'O microfone está bloqueado',
  deniedBody: 'Clique no cadeado ao lado do endereço, abra Microfone e escolha Permitir. Depois clique em Tentar de novo.',
  retry: 'Tentar de novo',
  continueWithout: 'Continuar sem microfone',
  unavailable: 'Nenhum microfone foi encontrado. Conecte um microfone ou escolha um nas configurações do navegador e tente de novo.',
} as const;

export interface ListMessage {
  readonly tone: 'busy' | 'idle' | 'warning' | 'blocking';
  readonly title: string;
  readonly hint: string;
  readonly help: { readonly anchor: string; readonly label: string } | null;
  readonly action: 'allow-microphone' | 'retry-microphone' | 'refresh' | null;
}

export const LIST_MESSAGES = {
  needMicrophone: {
    tone: 'warning',
    title: 'Libere o microfone para ver as salas',
    hint: `${MICROPHONE_TEXT.why} ${MICROPHONE_TEXT.privacy}`,
    help: { anchor: 'microfone', label: 'Por que o microfone?' },
    action: 'allow-microphone',
  },
  microphoneDenied: {
    tone: 'blocking',
    title: MICROPHONE_TEXT.deniedTitle + '.',
    hint: MICROPHONE_TEXT.deniedBody,
    help: { anchor: 'microfone', label: 'Por que o microfone?' },
    action: 'retry-microphone',
  },
  preparing: { tone: 'busy', title: 'Preparando a busca', hint: '', help: null, action: null },
  searching: { tone: 'busy', title: 'Procurando salas na sua rede', hint: '', help: null, action: null },
  empty: {
    tone: 'idle',
    title: 'Nenhuma sala encontrada',
    hint: 'Fique no mesmo Wi-Fi ou na mesma VPN de quem vai transmitir. Se recebeu um convite, use Entrar com convite.',
    help: null,
    action: null,
  },
  noVpnAddress: {
    tone: 'warning',
    title: 'Não achamos a sua rede',
    hint: 'Confira se o Wi-Fi ou a VPN está ligado e se o microfone está liberado.',
    help: { anchor: 'sem-vpn', label: 'Como resolver' },
    action: 'refresh',
  },
  signaling: {
    tone: 'blocking',
    title: 'Falha nos servidores de encontro (Nostr)',
    hint: 'Confira a internet ou altere os Relays Nostr no rodapé. Depois, clique em Atualizar.',
    help: { anchor: 'servidores-de-encontro', label: 'Como conferir' },
    action: 'refresh',
  },
  stopped: {
    tone: 'idle',
    title: 'A busca parou',
    hint: 'Ficou um tempo sem uso. Clique em Atualizar para procurar de novo.',
    help: null,
    action: 'refresh',
  },
  failed: {
    tone: 'blocking',
    title: 'A busca falhou',
    hint: 'Clique em Atualizar. Se continuar, confira a rede e o microfone.',
    help: { anchor: 'rota-fora-da-vpn', label: 'Como conferir' },
    action: 'refresh',
  },
} as const satisfies Record<string, ListMessage>;

export function unreachableMessage(count: number): ListMessage {
  return {
    tone: 'warning',
    title: `${count} ${plural(count, 'sala encontrada', 'salas encontradas')}, mas fora do seu alcance`,
    hint: 'Confira se você e quem transmite estão no mesmo Wi-Fi ou na mesma VPN.',
    help: { anchor: 'rota-fora-da-vpn', label: 'Como conferir' },
    action: 'refresh',
  };
}

export const INVITE_ERROR_TEXT: Readonly<Record<InviteError, string>> = {
  empty: 'Cole o link ou o código do convite.',
  'bad-link': 'Esse link não parece um convite do live-p2p. Peça outro ao host.',
  'bad-version': 'Esse convite é de outra versão. Peça um link novo ao host.',
  'bad-length': 'O código está incompleto ou é de outra versão. Copie um convite novo com o host.',
  'bad-symbol': 'O código tem um caractere que não existe nele. Confira as letras e os números.',
  'bad-checksum': 'O código não confere. Confira se digitou tudo certo ou cole o link do convite.',
};

const diagnosticText = {
  'mic-permission-needed': 'Libere o microfone para o navegador mostrar o endereço local.',
  'mic-permission-denied': 'O microfone está bloqueado. Libere no cadeado ao lado do endereço e tente de novo.',
  'no-vpn-candidates': 'O navegador não mostrou um endereço local ou da VPN. Confira a rede e libere o microfone.',
  'route-pending': 'Verificando a rota da conexão.',
  'route-blocked': 'Esta conexão não passa pela rede local ou VPN.',
  'route-unverifiable': 'Não foi possível confirmar uma rota local para esta conexão.',
  'route-changed': 'O caminho da conexão mudou. Verificando de novo.',
  'voice-route-blocked': 'O áudio da voz foi interrompido enquanto a rota é verificada.',
  'vpn-rtt-high': 'O ping está alto. Veja se o Radmin mostra Relay/TCP para essa pessoa.',
  'signaling-unreachable': 'Nenhuma conexão com os servidores de encontro (Nostr). Confira a internet ou troque os relays.',
  'signaling-failed': 'Não foi possível iniciar a sinalização Nostr. Confira os relays.',
  'signaling-manual-recovery': 'A conexão precisa ser refeita. Entre na sala de novo pelo convite ou código.',
  'peer-connection-error': 'A conexão direta (WebRTC) falhou. Confira a rede local ou VPN.',
  'peer-authentication-failed': 'Não foi possível confirmar a autenticidade da conexão. Confira o convite e a senha da sala.',
  'room-open-failed': 'Tente de novo. Se repetir, confira a rede e o microfone.',
  'join-timeout': 'Não achamos essa sala. Confira o código e a senha, e se quem transmite está na mesma rede.',
  'room-full': `A sala está cheia. O limite é de ${ROOM_LIMITS.maxPeers} pessoas.`,
  'protocol-mismatch': 'Essa sala usa outra versão do live-p2p. Atualize a página e tente de novo.',
  'browser-cannot-host': 'Este navegador só assiste. Para transmitir, use o Chrome, o Opera GX ou o Firefox no computador.',
  'capture-denied': 'A captura foi recusada. Tente de novo e escolha uma aba ou janela.',
  'capture-cancelled': 'Nenhuma aba ou janela foi escolhida para compartilhar.',
  'capture-no-audio': 'A aba veio sem áudio. Marque «Compartilhar áudio da aba» ao escolher a aba.',
  'capture-ended': 'O compartilhamento parou. Você pode escolher outra aba ou janela quando quiser.',
  'encoder-software-only': 'Sem aceleração de hardware, a sala usa só 480p.',
  'encoder-error': 'O codificador de vídeo parou e a transmissão foi interrompida. Compartilhe de novo.',
  'encoder-quality-lowered': 'O codificador de vídeo falhou. A transmissão continua numa qualidade menor.',
  'codec-unsupported': 'Este navegador não toca o vídeo da sala (H.264 com AAC ou Opus).',
  'mse-unsupported': 'Este navegador não toca vídeo ao vivo. Atualize o navegador ou o sistema.',
  'player-gap': 'Um trecho do vídeo não chegou e foi pulado.',
  'player-stall': 'O vídeo parou esperando dados.',
  'player-quota': 'O navegador limpou parte do buffer para liberar memória.',
  'media-backpressure-drop': 'A conexão com alguém está lenta e trechos foram descartados.',
  'media-message-too-large': 'Uma conexão recusou um pedaço do vídeo por ser grande demais.',
  'control-message-too-large': 'O navegador recusou uma mensagem da sala por ser grande demais.',
  'clock-unsynced': 'Sincronizando com o host.',
  'clock-worker-offset': 'O relógio estava um pouco adiantado ou atrasado. Já foi corrigido.',
  'holder-lost': 'O host saiu. A sala está escolhendo um novo.',
  'authority-suspended': 'A transmissão pausou porque parte da sala não responde.',
  'quorum-lost': 'A sala perdeu contato com a maior parte das pessoas.',
  'manual-recovery-available': 'Se os outros saíram mesmo, você pode retomar a sala por aqui.',
  'no-capable-host': 'Ninguém que ficou na sala consegue transmitir. Alguém com Chrome, Opera GX ou Firefox no computador precisa entrar.',
  'capture-deadline-expired': 'O prazo para compartilhar a aba acabou. A vez passou para o próximo.',
  'handoff-failed': 'A passagem de host não deu certo. O host atual continua.',
  'member-evicted': 'Alguém parou de responder e deixou de contar na escolha do host.',
  'parent-switched': 'O vídeo passou a vir de outra pessoa.',
};

export const DIAGNOSTIC_TEXT: Readonly<Record<DiagnosticCode, string>> = diagnosticText;

export const HELP_LINK_LABEL = 'Ver ajuda';

export const helpAnchorOf = (code: DiagnosticCode): string => DIAGNOSTICS[code].help;

export function describeOpenError(reason: unknown): { readonly code: DiagnosticCode | null; readonly message: string } {
  const code = (reason as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && Object.hasOwn(DIAGNOSTICS, code)) {
    const known = code as DiagnosticCode;
    return { code: known, message: DIAGNOSTIC_TEXT[known] };
  }
  return { code: null, message: 'Algo deu errado ao abrir a sala. Tente de novo. Se repetir, confira a rede e o microfone.' };
}
