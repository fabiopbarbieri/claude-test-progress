# Validação

Como validar o Test Progress e o que cada gate cobre. O resultado de cada
commit é o estado da CI no GitHub Actions; a presença de um workflow não
significa que uma execução passou. Para a matriz de versões, veja
[COMPATIBILITY](COMPATIBILITY.md).

## Gates reproduzíveis

```bash
# Fontes, contratos, concorrência, supervisor e árvores:
python3 scripts/check.py

# Adaptador Python com unittest e pytest no ambiente selecionado:
python3 scripts/check.py --smoke --pytest

# Silêncio, rotação, perda do worker/coordenador e cancelamento Linux:
python3 scripts/check-long-running.py

# Manifesto e integração real com o test kit de Mods:
claude plugin validate . --strict
claude plugin validate .claude-plugin/plugin.json --strict
claude plugin test .

# Cliente Claude real e execução silenciosa de pelo menos 15 minutos:
node scripts/check-soak.mjs 900
```

Os `validate --strict` pedem Claude Code 2.1.323+: a 2.1.301 reprova o campo
`engines` do manifest como desconhecido (sem `--strict`, só avisa) e não checa
tipos. Desde 2.1.323,
o `validate` checa os tipos de todo arquivo TypeScript em `hooks/`, `types/` e
`tests/` com as opções do próprio Claude (`strict`, `noUncheckedIndexedAccess`),
sem ler o `tsconfig.json`; as fixtures Angular em `tests/dependencies` levam
`// @ts-nocheck`, porque os tipos delas só existem na instalação do gate Karma.
Na CI, o `--strict` roda com a 2.1.334, cujos tipos têm o compare-and-set do `$.store` e o `unload`; a 2.1.323 e a 2.1.301, a versão mais antiga exercitada, rodam o `validate` sem `--strict` e o `plugin test`.

Escolha o Node do coletor por `PATH` ou `TEST_PROGRESS_NODE`. Os scripts de
desenvolvimento usam Python 3.10+; isso não adiciona Python ao bootstrap do plugin.
`--pytest` exige pytest no mesmo ambiente Python usado para executar o check.
Os checks usam projetos e estado temporários e não carregam configurações ou
credenciais de aplicativos reais.

Gates opcionais exigem as ferramentas dos respectivos aplicativos:

```bash
RUBY=/caminho/para/ruby python3 scripts/check-ruby.py
python3 scripts/check-rails.py --ruby /caminho/para/ruby
python3 scripts/check-junit.py --maven /caminho/para/mvn --node /caminho/para/node
python3 scripts/check-karma.py --angular 9 --frontend-node /caminho/node12 --node /caminho/node24 --chrome /caminho/chrome
python3 scripts/check-karma.py --angular 18 --frontend-node /caminho/node22 --node /caminho/node24 --chrome /caminho/chrome
python3 scripts/check-playwright.py --playwright latest --frontend-node /caminho/node24 --node /caminho/node24 --install-browser
```

As gems devem estar disponíveis no ambiente Ruby escolhido. Karma instala as
fixtures com lockfile em diretório temporário. O cancelamento usa polling do
Karma, observa 50 resultados reais de TestBed e deixa o 51º pendente: exige
`cancelled`, 50/51, nenhuma falha e `totalStable: false`. Os cenários normais
preservam os transportes padrão. Rails valida views e system tests com
`rack_test`; não comprova Selenium.

Playwright instala a fixture com lockfile e, com `--install-browser`, baixa o
Chromium da versão no diretório temporário. Antes da 1.52 o Playwright baixa de
hosts azureedge desativados; use
`PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.playwright.dev`.
O gate confere pass, fail, skip, flaky com retry e `test.fail()` contra o
relatório nativo, o opt-in pela flag `--reporter` e o cancelamento com um teste
resolvido e outro pendente (1/2).

## Cobertura dos contratos

| Área | Evidência |
| --- | --- |
| Cadastro, IDs, herança e diagnóstico sanitizado | `tests/collector/module-config.mjs` |
| Seleção explícita, ferramentas ausentes e runtimes independentes | `tests/collector/isolation.mjs`, `workspace.mjs` e gates dos adaptadores |
| Claims, snapshots, estado incompatível, corrupção por ID e recuperação | `tests/collector/module-state.mjs`, `lock-race.mjs` |
| Troca atômica normal e ancestral substituído por link | `tests/collector/module-state.mjs`; arquivo aberto vinculado ao pathname atual antes dos bytes |
| Preflight sem efeitos e barreira antes dos comandos | `tests/collector/module-batch.mjs` |
| Perda do CLI/worker, compensação e falhas comuns de suíte | `tests/collector/module-batch-faults.mjs` |
| Mudança de configuração, ACK final e reinício independente | `tests/collector/module-batch-races.mjs` |
| Doze workers silenciosos sob gravações e polling concorrentes | `tests/collector/module-batch-races.mjs`; exige ausência de compensação espúria |
| Cancelamento de filhos e netos no Linux | `tests/collector/module-tree.mjs` |
| Classificação da prova Windows e falha de infraestrutura | `tests/collector/module-windows-proof.mjs`, com provas sintéticas |
| Painel terminal/desktop: 0/1/2/12 módulos, layout largo e estreito, logs, legenda e callbacks obsoletos | `tests/panel.test.ts`, `language.test.ts` |
| Faixa acima do prompt, polling e propriedade do comando | `tests/activity.test.ts` |

`start all` prepara toda a seleção e não libera um subconjunto quando outro ID
falha. A preparação tem orçamento de 30 segundos, seguido de até 10 segundos
para confirmar o início e até 10 segundos para observar um abort. Isso não impõe
timeout à suíte. O supervisor destacado acompanha os workers após a saída do
CLI. Falhas de infraestrutura podem compensar o lote; teste reprovado, exit não
zero ou ausência de progresso não cancelam os irmãos. Após liberação, compensar
não desfaz efeitos externos já produzidos pelos comandos.

Snapshots e claims são relidos sob o mesmo mutation gate utilizado pelas
gravações do worker. Um gate abandonado bloqueia a operação até recuperação
manual; não expira por idade. Estado incompatível ou entrada insegura bloqueia
novos inícios. Corrupção segura associada a um ID bloqueia esse ID; consultas e
cancelamentos autenticados dos demais permanecem disponíveis. Veja o protocolo
em [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Painel em sessão real

A versão 0.3.0 foi conferida numa sessão real do Claude Code 2.1.290 no Linux,
com o plugin carregado por `--plugin-dir` e quatro módulos sintéticos
(`tests/collector/fixtures/panel-suite.mjs`): estados ocioso, rodando, total
desconhecido, concluído com falha e cancelado; logs sob o módulo; faixa de uma
linha acima do prompt, que some depois que as falhas são vistas. O painel
acoplado é estreito e usa o layout de duas linhas por módulo.

## Windows

O gate [check-windows.ps1](../scripts/check-windows.ps1) roda na CI hospedada
pelo workflow [Windows](../.github/workflows/windows.yml), com PowerShell 5.1/7 e
Node 14/24, e Node 12 separado para o aplicativo. Numa máquina Windows:

```powershell
# Execute uma vez em Windows PowerShell 5.1 e outra em PowerShell 7:
.\scripts\check-windows.ps1 -NodePath C:\tools\node24\node.exe -ProjectNode C:\tools\node12\node.exe
```

Para medir o custo do monitoramento com sessões reais, abra os Claudes com
`--plugin-dir` (por exemplo, dois na mesma pasta: um roda os testes e o outro
fica com o painel aberto) e, como Administrador:

```powershell
.\scripts\bench-sessions.ps1 -WindowSeconds 120 -Label dois-claudes -Output C:\tmp\dois-claudes.json
```

Por `claude.exe`, ele conta os processos que a sessão iniciou (eventos de
início do kernel, então nenhuma consulta curta escapa) e mede a CPU e a memória
da sessão e dos processos do coletor que estiverem vivos. Cada sessão tem a
própria pasta de estado: a segunda não vê os jobs da primeira.

Para medir o custo do coletor durante suítes pesadas (Angular 9 + Karma no
Node 14, Maven/JUnit no Java 17 e pytest, com mais de mil testes cada) e
comparar duas versões, use o [fluxo de benchmark pesado](../scripts/bench/README.md).
Ele separa a CPU e a memória por grupo de processo (coletor, Claude Code,
testes e antivírus) e só aceita rodadas com as contagens esperadas.

O gate recusa sistemas não Windows e verifica argv literal, DACL privada,
contenção por Job Object, filhos/netos, cancelamento, compensação por perda do
broker, `.cmd` e runtimes separados. Sintaxe e provas sintéticas no Linux não
comprovam esses comportamentos nativos. Os dois gates passaram numa VM Windows 11
em 06/10/2026, junto com o aceite visual do Mod no Claude Code
([detalhes](../WINDOWS.md#aceite-em-windows-11)). O Claude Desktop teve aceite na
mesma VM em 12/10/2026 ([detalhes](../WINDOWS.md#claude-desktop)). O aceite numa
máquina física permanece pendente.
