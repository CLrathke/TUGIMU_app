# TUG-IMU · Timed Up and Go instrumentado (POC)

Aplicativo web (PWA) que instrumenta o teste **Timed Up and Go (TUG)** usando o
IMU do próprio celular. O aparelho fica **preso ao peito/esterno com faixa** e a
calibração é **individual e obrigatória antes de cada sessão**.

> Prova de conceito — **não** é dispositivo médico validado.

## O que é o TUG

O TUG mede o tempo que uma pessoa leva para:
1. levantar de uma cadeira,
2. andar 3 m,
3. dar meia-volta,
4. voltar,
5. sentar novamente.

É um indicador clínico de mobilidade e risco de queda. O TUG-IMU decompõe esse
tempo em fases (reação, levantar, ida, giro, volta, sentar) e estima passos,
cadência, velocidade da marcha e ângulo do giro.

## Como o app funciona

### 1. Aquisição do sinal
- Usa a **Generic Sensor API** (Chrome/Android, ~60 Hz) e cai para
  **DeviceMotionEvent** (iOS/Safari) quando necessário.
- Exige **contexto seguro** (HTTPS ou `localhost`).

### 2. Processamento (pipeline)
- Passa-baixa para estimar a **direção da gravidade** (sem integração → sem
  deriva).
- Cálculo da **postura do tronco** (0 = em pé, 1 = sentado) por projeção do
  vetor de gravidade atual na reta entre os vetores calibrados sentado/em pé.
- Detecção de **passos** pela magnitude da aceleração (pico + intervalo mínimo).
- **Yaw** (giro) por projeção do giroscópio no eixo vertical, com remoção de viés
  em repouso.

### 3. Calibração personalizada (obrigatória)
- 7 etapas × 5 s ≈ 35 s, começando e terminando em pé, com 3 ciclos
  sentar/levantar.
- Aprende, para aquele paciente e aquela montagem:
  - vetores de gravidade médios sentado (`sitUp`) e em pé (`standUp`);
  - separação angular entre as posturas e a dispersão de cada uma;
  - piso de ruído e ajuste dos tempos de estabilização;
  - limiar de rajada de aceleração usado para confirmar transições.
- Se a separação for pequena (< ~4°), a calibração é marcada como **fraca** e o
  app passa a detectar as transições pela **sequência de eventos** (rajadas de
  aceleração), em vez da postura.
- O perfil é salvo no `localStorage` indexado pelo **ID do participante**; trocar
  de paciente invalida a calibração.

### 4. Máquina de estados do teste
```
SITTING → (rajada) → STANDING → WALKING_OUT → TURNING → WALKING_BACK → DONE (sitDown)
```
- O cronômetro começa no **2º bipe** (largada).
- O teste termina quando o sentar é detectado; o app ainda grava ~2 s extras
  para visualizar o sinal de sentar no gráfico.

### 5. Resultados
- Tempo total + fases (reação, levantar, ida, giro, volta, sentar).
- Métricas: passos, cadência, giro, velocidade estimada, distância, amostras.
- Gráfico com 3 faixas: postura (verde), giro (amarelo), movimento (azul) +
  linhas verticais com o nome dos eventos.
- Exportação CSV (amostras brutas) e JSON.

## Como usar

1. Abra o app (HTTPS ou `http://localhost`).
2. Prenda o celular no peito/esterno, tela para fora, parte superior para cima.
3. Informe o **ID do participante**.
4. Toque em **Calibrar este paciente** e siga as 7 etapas (≈ 35 s).
5. Com o perfil válido, **Iniciar teste** fica liberado. Siga a narração:
   - 5 s em pé → 1º bipe: sente e aguarde 5 s → 2º bipe: levante, ande até a
     marca, vire e sente.
6. Ao final, veja o tempo total, as fases, métricas, a curva e exporte CSV/JSON.

## Execução local

### HTTPS (recomendado — sensores funcionam no celular)
```bash
python serve.py
```
Abra no celular (mesma Wi-Fi):
```
https://<IP_DO_PC>:8443/index.html
```
Aceite o certificado autoassinado (Avançado → Prosseguir).

### HTTP (apenas localhost / capturas)
```bash
python capture_server.py
```
- `http://localhost:8000/` no PC.
- Com cabo USB: `adb reverse tcp:8000 tcp:8000` e abra `http://localhost:8000/`
  no Chrome do celular.

## Testes automatizados

Abra `test/sim.html` no navegador (mesmo servidor). Os cenários incluem:
- TUG típico, lento/frágil, sem giro, ruído alto, montagem diferente.
- Separação fraca (fallback por eventos).
- Perfis aprendidos nas capturas reais (`captures/`).

## Estrutura do projeto

```
tug-imu/
├── index.html
├── css/styles.css
├── js/
│   ├── app.js        # interface, voz, calibração, testes
│   ├── core.js       # pipeline IMU, detector, calibração, simulador
│   ├── sensors.js    # aquisição (Generic Sensor / DeviceMotion)
│   └── capture.js    # captura de sinal bruto (laboratório)
├── test/sim.html     # testes
├── captures/         # capturas reais do IMU
├── serve.py          # servidor HTTPS local
├── capture_server.py # servidor de capturas
└── README.md
```

## Privacidade

- Os dados ficam **no aparelho** (`localStorage`).
- Nenhuma informação é enviada a servidores externos.
- As capturas de laboratório são salvas localmente no PC via `capture_server.py`.

## Avisos

- POC, **não** é dispositivo médico validado.
- Mantenha a aba em primeiro plano durante o teste (wake lock solicitado).
- A calibração é individual e deve ser repetida ao trocar de paciente ou de
  montagem do celular.