# TUG-IMU · Prova de conceito

Instrumenta o Timed Up and Go (TUG) com o IMU do celular, direto no navegador
(PWA). O aparelho fica **preso ao peito/esterno com faixa**, e a calibração é
**individual e obrigatória antes de cada sessão**.

## Como usar

1. Abra o app (HTTPS ou `http://localhost`).
2. Prenda o celular no peito/esterno, tela para fora, parte superior para cima.
3. Informe o **ID do participante**.
4. Toque em **Calibrar este paciente** e siga as 7 etapas (≈ 35 s, 3 ciclos
   de sentar/levantar). O app aprende as posturas sentado/em pé e as rajadas
   de movimento daquele paciente.
5. Com o perfil válido, **Iniciar teste** fica liberado. Siga a narração:
   5 s em pé → 1º bipe: sente e aguarde 5 s → 2º bipe: levante, ande até a
   marca, vire e sente.
6. Ao final, veja o tempo total, as fases, métricas, a curva e exporte CSV/JSON.

Se a separação entre sentado e em pé for pequena (< 4°), a calibração é marcada
como fraca e o app passa a detectar as transições pela **sequência de eventos**
(rajadas de aceleração), em vez da postura.

## Testes no navegador

Abra `test/sim.html` (servido pelo mesmo servidor). Os cenários sintéticos
incluem montagem no tronco, ruído, separação fraca e perfis aprendidos nas
capturas reais (`captures/`).

## Acesso ao celular via USB (Android)

```
adb reverse tcp:8000 tcp:8000
adb shell am start -n com.android.chrome/com.google.android.apps.chrome.Main -a android.intent.action.VIEW -d http://localhost:8000/index.html?v=4
```

O `adb reverse` não sobrevive a desconexão: repita após reconectar o aparelho.

## Avisos

- POC, **não** é dispositivo médico validado.
- Mantenha a aba em primeiro plano durante o teste (wake lock solicitado).
- Os dados ficam no aparelho (localStorage).
