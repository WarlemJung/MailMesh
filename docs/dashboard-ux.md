# Dashboard — fluxo guiado (homologação)

O frontend permanece Vite + TypeScript, sem novas dependências, e usa somente a API administrativa existente.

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
