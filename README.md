> [!IMPORTANT]
> **Este repositório mudou para [fabiopbarbieri/claude-plugins](https://github.com/fabiopbarbieri/claude-plugins)** e está arquivado. As instalações feitas a partir daqui continuam funcionando, mas não recebem versões novas. Como trocar a sua: [Migrar do repositório antigo](https://github.com/fabiopbarbieri/claude-plugins/blob/main/plugins/test-progress/README.md#migrar-do-repositório-antigo).

# Claude Test Progress

![Test Progress](docs/assets/logo.png)

**Acompanhe suas suítes de teste no Claude Code enquanto elas rodam em segundo plano.**
Plugin `test-progress`, um [Claude Code Mod](https://code.claude.com/docs/en/plugins/mods/create)
independente da Anthropic. Versão **0.17.0**, licença **MIT**.

![Painel do Test Progress com sete módulos de projetos fictícios](docs/assets/panel.png)

- **Um painel para todas as suítes:** Maven/JUnit, Karma/Angular, Playwright,
  pytest/unittest, RSpec, Rails/Minitest ou qualquer comando.
- **Progresso ao vivo:** barra, percentual, ✓ passaram, ✗ falharam, ⊘ ignorados e tempo.
- **Ações no próprio painel:** `▶` inicia, `■` cancela, `↻ Apenas com erro` reexecuta
  só o que falhou e clicar no nome abre o log com as cores do runner.
- **Resumo acima do prompt:** uma linha com o que está rodando e as falhas ainda não vistas.

O topo do painel conta módulos com sucesso / com erro / total. O percentual é
testes resolvidos / total conhecido; `~` indica total parcial, que ainda pode
crescer. **100% não comprova sucesso**: confira estado, falhas e código de saída.

## Instalar

Com acesso SSH ao GitHub configurado, rode no Claude Code **um comando por vez**
(colados juntos, as linhas seguintes viram argumentos do primeiro):

```text
/plugin marketplace add git@github.com:fabiopbarbieri/claude-test-progress.git
```

```text
/plugin install test-progress@test-progress-marketplace
```

```text
/reload-plugins
```

Depois, `/test-progress help`, `/test-progress paths` e `/test-progress list`.
Instalação por terminal, clone SSH e `--plugin-dir`: [guia de uso](docs/USAGE.md).

## Configurar

O jeito mais simples é pedir ao Claude: a skill `test-progress:configure`
cadastra as suítes do projeto e explica erros do painel. Depois, quando você
pedir para rodar os testes, o Claude os inicia pelo coletor, para o run
aparecer no painel: pela ferramenta `mcp__test-progress__tests`, que o Mod
registra em cada sessão, ou pela skill `test-progress:run-tests` via Bash
onde a ferramenta não alcança (subagente em outro diretório, `claude -p` sem o
Mod). `list`, `status`, `logs` e `history` não pedem permissão; `start` e
`cancel` seguem as suas regras de permissão para `mcp__test-progress__tests` e,
sem regra, perguntam antes.

### Histórico

O Mod guarda as últimas 50 execuções concluídas (`completed` ou `failed`) de
cada módulo, por diretório, no armazenamento do plugin
(`~/.claude/plugins/store/`), e elas valem entre sessões. Execuções canceladas
ou com erro ficam de fora. Peça ao Claude o histórico dos testes: a ação
`history` da ferramenta responde com séries de `passed`, `failed` e `skipped`
pela data de fim de cada execução, e o mod embutido easel do Claude Code
desenha o gráfico embaixo da resposta (assinatura claude.ai, macOS ou Linux;
**Auto charts** em `/config`). Só entram execuções que o Mod viu terminar a
partir desta versão. O gráfico só aparece a partir de 3 execuções
do módulo; com menos, o Claude resume os números.

O cadastro fica em `.claude/test-progress.json`, no diretório em que você abriu
a sessão. Exemplo para um app Maven com `mvnw` na raiz:

```json
{
  "schemaVersion": 1,
  "modules": {
    "api": {
      "label": "API",
      "command": ["./mvnw", "test"],
      "cwd": ".",
      "adapter": "maven",
      "runtime": "inherit"
    }
  }
}
```

`command` é argv (um item por argumento, sem shell). Para contar testes em
outras suítes, use os [adapters](adapters/README.md) pelo caminho absoluto
mostrado em `/test-progress paths`. Exemplos prontos, templates pessoais e
todos os campos: [configurar seu projeto](docs/USAGE.md#configurar-seu-projeto).

## Comandos

| Comando | Ação |
| --- | --- |
| `/test-progress` | Abre ou fecha o painel, sem iniciar testes |
| `/test-progress list` | Lista módulos e diagnósticos |
| `/test-progress start <id>` / `start all` | Inicia um módulo / todos os habilitados |
| `/test-progress logs <id>` | Mostra o log do módulo |
| `/test-progress cancel <id>` / `cancel all` | Cancela a execução |
| `/test-progress help` / `paths` | Ajuda / caminhos da instalação |

Acrescente `--text` para a saída em texto. O autocomplete do prompt sugere as
ações e os IDs cadastrados. A partir do Claude Code 2.1.300, o prompt mostra em
cinza, depois do cursor, os módulos que uma ação aceita assim que ela é digitada
(`/test-progress start` → `api | web | all`, cortada com `…+N` quando não cabe)
ou o resto da única opção que o texto digitado já define; só o que foi digitado
é enviado. No painel, `⇅` alterna a ordem dos
módulos (cadastro, nome, recentes, atenção) e `?` mostra a legenda.

Quando todas as execuções terminam e alguma falhou, o painel abre sozinho no log
do primeiro módulo com falha, inclusive para execuções iniciadas pelo Claude via
CLI. Ele não toma o teclado e, por ser aberto pelo mod, só aparece com o terminal
largo o bastante (144 colunas); fechado, não reabre para as mesmas execuções.

No mesmo momento sai uma notificação nativa ("Falharam: API (1 ✗)") pelo canal
de notificação configurado no Claude Code, para avisar mesmo longe do terminal ou
enquanto o painel espera largura.

## Atualizar ou remover

**Encerre os jobs antes de trocar a instalação:** fechar o painel, recarregar ou
desinstalar não para processos em segundo plano.

```bash
claude plugin marketplace update test-progress-marketplace
claude plugin update test-progress@test-progress-marketplace --scope user
```

Para remover:

```bash
claude plugin uninstall test-progress@test-progress-marketplace --scope user
```

Depois de atualizar, confira `/test-progress paths` e ajuste os caminhos dos
adapters. [Procedimento completo](docs/USAGE.md#atualizar-com-jobs-encerrados).

## Compatibilidade

Claude Code **2.1.296+** e Node **14+** para o coletor. Linux e WSL são o caminho
principal; Windows nativo tem [guia próprio](WINDOWS.md). O plugin não instala
runners, browsers nem runtimes. Versões testadas por suíte:
[compatibilidade](docs/COMPATIBILITY.md).

## Guias

[Uso](docs/USAGE.md) · [Diagnóstico](docs/TROUBLESHOOTING.md) ·
[Compatibilidade](docs/COMPATIBILITY.md) · [Windows](WINDOWS.md) ·
[Angular 9](ANGULAR9.md) · [Validação](docs/VALIDATION.md) ·
[Extensões](docs/EXTENDING.md) · [Contribuição](CONTRIBUTING.md) ·
[CI e governança](docs/CI-GOVERNANCE.md) · [Segurança](SECURITY.md) ·
[Licença MIT](LICENSE)
