# Dashboard — fluxo guiado (homologação)

O frontend permanece Vite + TypeScript, sem novas dependências, e usa somente a API administrativa/versionada.

## Navegação

1. **Visão geral:** visualizar projetos, selecionar aplicação e iniciar o fluxo.
2. **Provedores:** cadastrar Resend/Brevo, verificar prioridade e desativar provedores com confirmação.
3. **Chaves API:** gerar e copiar token uma única vez; revogar chaves com confirmação.
4. **Testar envio:** informar uma chave de projeto e confirmar explicitamente o envio real.

Os painéis são mutuamente exclusivos para reduzir a sobrecarga visual. A navegação em dispositivos pequenos usa rolagem horizontal, sem esconder funções. A seleção do projeto continua acessível entre as etapas.

## Segurança e acessibilidade

- A chave administrativa continua apenas em memória; nenhum segredo é armazenado em localStorage/sessionStorage.
- Ao bloquear a sessão são limpos o segredo gerado, a chave de envio e a credencial temporária de provedor.
- Ao trocar de projeto são limpos o segredo gerado e a chave de envio anterior.
- Os controles de chaves revogadas e provedores desativados possuem HTML disabled, e ações destrutivas exigem confirmação.
- Mensagens utilizam role=status e aria-live; o aviso é fixo e não desloca o layout.
- Formulários de cadastro ficam em painéis expansíveis. Estados vazios mostram o próximo passo.

## Checklist de homologação visual

- 360/390/768/1440 px: sem overflow horizontal do conteúdo principal e sem elementos sobrepostos.
- Login inválido: mantém a tela bloqueada, com aviso legível.
- Login válido: overview, seleção de projeto, navegação por abas e lock.
- Projeto novo: abre Provedores; cadastro e revogação atualizam contadores e botões desabilitados.
- Alternância de projeto: limpa a chave temporária de teste, sem trocar credenciais entre projetos.
- Envio real: solicita confirmação e mostra apenas aceite, não entrega garantida.
- Verificar rede, CSP, teclado e console do navegador após o build.

A verificação de TypeScript, dependências e Docker é feita no CI; a homologação visual com Chrome e o teste com provedor real permanecem verificações separadas.


## Tentativas de envio após resultado incerto

O formulário preserva em memória a mesma chave de idempotência quando projeto, token e mensagem não mudam. Isso evita que um clique repetido após timeout gere outra operação e potencial envio duplicado. Quando o provedor confirma aceitação (HTTP 202), uma nova ação deliberada recebe outra chave.

O estado é apagado ao trocar de projeto ou bloquear o painel. A comparação utiliza um SHA-256 local, sem guardar uma cópia duradoura do token em plaintext. Um teste automatizado cobre replay, mudança de credencial e limpeza de estado.

Um resultado incerto continua exigindo inspeção ou reconciliação no backend; nunca presume entrega. O botão de envio fica indisponível enquanto a requisição está em andamento, e os avisos temporários não ocupam espaço permanente.

## Prioridade e roteamento

No painel **Provedores**, o administrador pode editar a prioridade de um provedor ativo sem recadastrar sua credencial (API PATCH autenticada). O formulário sugere a menor prioridade ativa, para distribuir carga entre provedores da mesma faixa. A prioridade maior permanece reservada para contingência. A lista de tipos e contas vem da API; o cadastro aceita peso entre 1 e 100. O painel permite editar peso e prioridade e vincular credenciais reutilizáveis. A alteração afeta somente os próximos envios; replays idempotentes não fazem novo roteamento.

## Gerenciamento de projetos

No painel **Visão geral**, o projeto ativo pode ser renomeado pelo endpoint administrativo PATCH sem invalidar suas chaves. A opção **Desativar projeto** solicita que o administrador digite exatamente o nome do projeto e avisa que não há reativação disponível no painel. A desativação invalida imediatamente todas as chaves desse projeto, enquanto credenciais criptografadas, histórico e auditoria continuam no SQLite. Projetos inativos deixam de aparecer no seletor de projetos utilizáveis e são mostrados apenas em uma seção de consulta; o total da visão geral conta somente projetos ativos.

## Regressões corrigidas na homologação P0

Trocar o projeto ativo agora sincroniza imediatamente o título, campo de renomeação e controles de projeto, evitando alteração no projeto errado. Nomes são normalizados com `trim()` e entradas apenas com whitespace são rejeitadas pelo schema no backend tanto na criação quanto na renomeação; o frontend valida antes de enviar.

## Privacidade no bloqueio da sessão

O bloqueio limpa o token administrativo da memória da aplicação, credenciais temporárias e valores de formulários, além de remover as listas de projetos, provedores e chaves do DOM oculto. Esses dados são recarregados apenas após novo acesso administrativo.

## Reteste de acessibilidade e mobile (homologação P2)

Os botões primários adotam azul escuro compatível com contraste WCAG AA, com altura mínima de 44 px, inclusive controles de expansão. O editor de prioridade empilha ações em telas pequenas, o badge administrativo é oculto em até 480 px e o cabeçalho mantém espaço para 'Bloquear'. O menu de etapas ganha uma pista de rolagem horizontal no celular. Controles dinâmicos `aria-controls` referenciam agora o formulário inteiro. Textos restantes foram traduzidos e singular/plural dos contadores é dinâmico. O favicon é servido por data URI SVG compatível com a CSP existente. A auditoria visual final em 360/390/768/1366/1920 px permanece necessária.

## Reteste corretivo DEF-11 (2026-12-19)

O editor de prioridade abaixo de 601 px tinha `flex-direction:column` com `flex-wrap:wrap` e `flex-basis:100%` herdados; isso criava uma segunda coluna horizontal, mesmo com formulário em grid. Agora, no breakpoint mobile, o registro usa `flex-wrap:nowrap`, o editor usa `flex-basis:auto`, e campos e botões têm `min-width:0`. Adicionou-se um teste estático da regra responsiva ao CI para impedir a reintrodução dessas declarações. **Validação visual real ainda necessária:** abrir o editor em 360×800, 390×844, 600×800, 601×800 e 768×1024 e verificar `document.documentElement.scrollWidth <= window.innerWidth`, alinhamento do formulário ao card e altura natural de campos.

## Acabamento final da homologação (2026-12-19)

A legenda de projetos mostra `Projeto` com exatamente 1 projeto ativo e `Projetos` nos demais casos. A pista de navegação horizontal só é visível quando `scrollWidth > clientWidth + 1`, não apenas por largura do viewport: em 600 px sem transbordamento a mensagem deixa de aparecer. O cálculo é atualizado quando o painel troca de área e quando a janela é redimensionada. Testes unitários cobrem singular/plural e navegação que cabe/transborda. O comando raiz `corepack pnpm typecheck` / `corepack pnpm test` não exige mais que o executável `pnpm` esteja no PATH no Windows.

## Painel operacional

**Contas e credenciais** permite criar, renomear, editar cotas e excluir somente contas sem uso, ver consumo UTC, cadastrar/desativar credenciais globais e configurar/remover segredos de webhook. **Operações** mostra métricas, circuitos e cooldowns, últimas 100 entradas da fila/DLQ, tentativas e reconciliações por projeto (inclusive desativado), inspeção por chave original com eventos anonimizados, reconciliação confirmada e snapshots de backup. DLQ não tem botão de reenvio: payloads terminais foram apagados. Teste de envio também aceita fila, múltiplos destinatários, CC/BCC, Reply-To e HTML. O painel não armazena segredos no navegador. Logout repõe defaults de teste e limpa dados/segredos; HTTP 401 administrativo bloqueia a sessão. O aviso pode ser dispensado.

A suíte de navegador `corepack pnpm --filter @mailmesh/api dashboard:smoke` exige Chrome/Chromium e usa adaptador simulado, sete larguras e seis vistas.

## Console administrativo responsivo

O painel usa sidebar em telas largas e menu recolhível em telas menores. A visão geral separa a contagem global de projetos das chaves e vínculos do projeto ativo, mostra os pesos relativos da primeira faixa de prioridade (não tráfego real) e contadores do processo. Projetos, contas, roteamento, chaves, envio, monitoramento, fila/DLQ, entregas e backups têm telas próprias. A configuração de webhooks permanece junto à conta, preservando seu vínculo. Contas mostram consumo UTC com barras de progresso; configurações são expansíveis. A tela de entregas mostra a distribuição das últimas 100 tentativas por conta, incluindo falhas, não uma série histórica completa.

Os históricos têm pesquisa e paginação local (10 registros por página, até os 100 retornados pela API). A área operacional permite atualização a cada 30 segundos por opção, apenas na tela de monitoramento visível; não persiste a opção nem atualiza formulários de edição. As confirmações utilizam diálogo modal com cancelamento e, na desativação de projeto, correspondência exata do nome. Backup e reconciliação continuam protegidos. Não foram adicionadas dependências, endpoints ou migrações de dados.

O smoke Chromium agora contempla dez telas e sete larguras, pesquisa, filtro, confirmação, métricas e a corrida de atualização de histórico durante inspeção. O teste utiliza somente provedores simulados.
