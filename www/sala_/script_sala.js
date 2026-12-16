const TEMP_MIN = 16;
const TEMP_MAX = 30;
const COOLDOWN_COMANDO_MS = 6500; // Ignora polling antigo logo após enviar comando

const parametros = new URLSearchParams(window.location.search);
const nomeSala = parametros.get('sala');

const configSalaAtual = (typeof obterConfigSala === "function")
    ? obterConfigSala(nomeSala || "1")
    : null;

let tituloFormatado = "Sala --";

if (nomeSala) {
    if (!isNaN(nomeSala)) {
        tituloFormatado = `Sala ${nomeSala.padStart(2, '0')}`;
    } else {
        tituloFormatado = nomeSala.replace(/_/g, ' ');
    }
    document.getElementById('salaNum').innerText = tituloFormatado;
    document.title = `${tituloFormatado} - Automação IFRJ`;
}

let IP_ESP32 = configSalaAtual?.ip || "http://esp32-sala05.local";
let IP_ESP32_CAM = configSalaAtual?.cam || "http://cam-sala05.local:81/stream";

// Recuperação segura do estado salvo
const statusSalvo = JSON.parse(localStorage.getItem(tituloFormatado));

let portaVR = statusSalvo ? Boolean(statusSalvo.porta) : false;
let luzVR = statusSalvo ? Boolean(statusSalvo.iluminacao) : false;

let ar1VR = statusSalvo?.ar1 ? Boolean(statusSalvo.ar1[0]) : false;
let tempAr1 = statusSalvo?.ar1 ? Number(statusSalvo.ar1[1]) : 23;
let timerTemp1 = null;

let ar2VR = statusSalvo?.ar2 ? Boolean(statusSalvo.ar2[0]) : false;
let tempAr2 = statusSalvo?.ar2 ? Number(statusSalvo.ar2[1]) : 23;
let timerTemp2 = null;

// Controle de concorrência e proteção contra reset elétrico do ESP32
let ultimoComandoEm = 0;
let ultimoEstadoDesejado = statusSalvo || null;
let recuperandoReset = false;

function marcarComandoRecente() {
    ultimoComandoEm = Date.now();
}

function salvarEstadoLocal() {
    const estadoAtual = {
        porta: portaVR,
        iluminacao: luzVR,
        ar1: [ar1VR, tempAr1],
        ar2: [ar2VR, tempAr2],
        atualizadoEm: Date.now()
    };
    ultimoEstadoDesejado = estadoAtual;
    localStorage.setItem(tituloFormatado, JSON.stringify(estadoAtual));
}

// Elementos de UI
const portaBtn = document.getElementById("btnPorta");
const portaBadge = document.getElementById("badgePorta");
const portaIcon = document.getElementById("iconPorta");

const luzBtn = document.getElementById("btnLuz");
const luzBadge = document.getElementById("badgeLuz");
const luzIcon = document.getElementById("iconLuz");

const connectionStatus = document.getElementById("connectionStatus");
const statusText = document.getElementById("statusText");

function showToast(message, isError = false) {
    const toast = document.getElementById("toast");
    toast.innerText = message;
    toast.className = `toast show ${isError ? 'error' : ''}`;
    setTimeout(() => {
        toast.className = "toast";
    }, 3000);
}

function renderPorta() {
    if (!portaVR) {
        portaBtn.innerText = "Fechar Porta";
        portaBtn.classList.add("active");
        portaBadge.innerText = "DESTRANCADA";
        portaBadge.className = "badge badge-aberta";
        portaIcon.innerText = "lock_open";
        portaIcon.style.color = "var(--success)";
    } else {
        portaBtn.innerText = "Abrir Porta";
        portaBtn.classList.remove("active");
        portaBadge.innerText = "TRANCADA";
        portaBadge.className = "badge badge-fechada";
        portaIcon.innerText = "lock";
        portaIcon.style.color = "var(--danger)";
    }
}

function renderLuz() {
    if (luzVR) {
        luzBtn.innerText = "Desligar Luz";
        luzBtn.classList.add("active");
        luzBadge.innerText = "LIGADA";
        luzBadge.className = "badge badge-ligado";
        luzIcon.innerText = "lightbulb";
        luzIcon.style.color = "#eab308";
    } else {
        luzBtn.innerText = "Ligar Luz";
        luzBtn.classList.remove("active");
        luzBadge.innerText = "DESLIGADA";
        luzBadge.className = "badge badge-desligado";
        luzIcon.innerText = "lightbulb";
        luzIcon.style.color = "var(--text-muted)";
    }
}

function renderAr(id) {
    const isAr1 = id === 1;
    const arVR = isAr1 ? ar1VR : ar2VR;
    const tempAr = isAr1 ? tempAr1 : tempAr2;
    const arBtn = document.getElementById(isAr1 ? "btnAr1" : "btnAr2");
    const arBadge = document.getElementById(isAr1 ? "badgeAr1" : "badgeAr2");
    const arIcon = document.getElementById(isAr1 ? "iconAr1" : "iconAr2");
    const tempDisplay = document.getElementById(isAr1 ? "tempAr1" : "tempAr2");

    if (!arVR) {
        arBtn.innerText = `Ligar Ar 0${id}`;
        arBtn.classList.remove("active");
        arBadge.innerText = "DESLIGADO";
        arBadge.className = "badge badge-desligado";
        arIcon.style.color = "var(--text-muted)";
    } else {
        arBtn.innerText = `Desligar Ar 0${id}`;
        arBtn.classList.add("active");
        arBadge.innerText = "LIGADO";
        arBadge.className = "badge badge-ligado";
        arIcon.style.color = "var(--info)";
    }
    tempDisplay.innerText = tempAr;
}

async function enviarComando(rota, corpo) {
    marcarComandoRecente();
    try {
        const resposta = await fetch(`${IP_ESP32}${rota}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(corpo),
            signal: AbortSignal.timeout(4000)
        });

        if (!resposta.ok) {
            const dados = await resposta.json().catch(() => ({}));
            throw new Error(dados.erro || `HTTP ${resposta.status}`);
        }
        marcarComandoRecente();
        setConexaoStatus(true);
    } catch (erro) {
        setConexaoStatus(false);
        throw erro;
    }
}

// Detecta se o ESP32 reiniciou sozinho (voltando tudo para o padrão de boot)
function esp32SofreuResetDeBoot(statusEsp) {
    if (!ultimoEstadoDesejado) return false;

    const espNoPadraoDeFabrica =
        statusEsp.luz === false &&
        statusEsp.tranca === "trancado" &&
        statusEsp.ar1?.ligado === false &&
        Math.round(statusEsp.ar1?.temp ?? statusEsp.ar1?.temperatura ?? 23) === 23 &&
        statusEsp.ar2?.ligado === false &&
        Math.round(statusEsp.ar2?.temp ?? statusEsp.ar2?.temperatura ?? 23) === 23;

    const haviaAlgoAtivoOuDiferente =
        ultimoEstadoDesejado.iluminacao === true ||
        ultimoEstadoDesejado.porta === false ||
        ultimoEstadoDesejado.ar1?.[0] === true ||
        ultimoEstadoDesejado.ar1?.[1] !== 23 ||
        ultimoEstadoDesejado.ar2?.[0] === true ||
        ultimoEstadoDesejado.ar2?.[1] !== 23;

    return espNoPadraoDeFabrica && haviaAlgoAtivoOuDiferente;
}

async function restaurarEstadoAposQuedaESP() {
    if (recuperandoReset || !ultimoEstadoDesejado) return;
    recuperandoReset = true;
    marcarComandoRecente();

    try {
        if (ultimoEstadoDesejado.iluminacao) {
            await enviarComando("/luz", { ligar: true });
        }
        if (!ultimoEstadoDesejado.porta) {
            await enviarComando("/tranca", { destrancar: true });
        }
        if (ultimoEstadoDesejado.ar1?.[0]) {
            await enviarComando("/ar", {
                id: 1,
                ligar: true,
                temperatura: ultimoEstadoDesejado.ar1[1]
            });
        }
        if (ultimoEstadoDesejado.ar2?.[0]) {
            await enviarComando("/ar", {
                id: 2,
                ligar: true,
                temperatura: ultimoEstadoDesejado.ar2[1]
            });
        }
        showToast("ESP32 reiniciou — estado da sala restaurado!");
    } catch (_) {
        // Se falhar, mantém a UI local e tenta na próxima sincronização
    } finally {
        recuperandoReset = false;
    }
}

async function atualizarStatus() {
    // Não sobrescreve a tela enquanto o usuário ajusta temperatura ou logo após um comando
    if (timerTemp1 || timerTemp2 || recuperandoReset) return;
    if (Date.now() - ultimoComandoEm < COOLDOWN_COMANDO_MS) return;

    const inicioRequisicao = Date.now();

    try {
        const resposta = await fetch(`${IP_ESP32}/status`, { signal: AbortSignal.timeout(3000) });
        const status = await resposta.json();

        // Descarta a resposta se um comando foi enviado enquanto o fetch estava em andamento
        if (ultimoComandoEm > inicioRequisicao || timerTemp1 || timerTemp2) return;

        // Se a placa reiniciou por pico de energia, restaura o estado em vez de resetar o site
        if (esp32SofreuResetDeBoot(status)) {
            setConexaoStatus(true);
            await restaurarEstadoAposQuedaESP();
            return;
        }

        luzVR = Boolean(status.luz);
        portaVR = status.tranca === "trancado";

        if (status.ar1) {
            ar1VR = Boolean(status.ar1.ligado);
            tempAr1 = Math.round(status.ar1.temperatura ?? status.ar1.temp ?? 23);
        }
        if (status.ar2) {
            ar2VR = Boolean(status.ar2.ligado);
            tempAr2 = Math.round(status.ar2.temperatura ?? status.ar2.temp ?? 23);
        }

        renderPorta();
        renderLuz();
        renderAr(1);
        renderAr(2);
        setConexaoStatus(true);
        salvarEstadoLocal();
    } catch (erro) {
        setConexaoStatus(false);
    }
}

function setConexaoStatus(online) {
    if (online) {
        connectionStatus.className = "connection-status conectado";
        statusText.innerText = "Online";
    } else {
        connectionStatus.className = "connection-status desconnectado";
        statusText.innerText = "Offline";
    }
}

async function abrirPorta() {
    portaVR = !portaVR;
    renderPorta();
    salvarEstadoLocal();
    try {
        await enviarComando("/tranca", { destrancar: !portaVR });
        showToast(!portaVR ? "Porta destrancada!" : "Porta trancada!");
    } catch (erro) {
        portaVR = !portaVR;
        renderPorta();
        salvarEstadoLocal();
        showToast("Erro ao acionar porta.", true);
    }
}

async function ligarLuz() {
    luzVR = !luzVR;
    renderLuz();
    salvarEstadoLocal();
    try {
        await enviarComando("/luz", { ligar: luzVR });
        showToast(luzVR ? "Luzes ligadas!" : "Luzes desligadas!");
    } catch (erro) {
        luzVR = !luzVR;
        renderLuz();
        salvarEstadoLocal();
        showToast("Erro ao acionar iluminação.", true);
    }
}

async function ligarAr(id) {
    if (id === 1) {
        ar1VR = !ar1VR;
        renderAr(1);
        salvarEstadoLocal();
        try {
            await enviarComando("/ar", { id: 1, ligar: ar1VR, temperatura: tempAr1 });
            showToast(ar1VR ? "Ar 01 ligado!" : "Ar 01 desligado!");
        } catch (erro) {
            ar1VR = !ar1VR;
            renderAr(1);
            salvarEstadoLocal();
            showToast("Erro ao acionar Ar 01.", true);
        }
    } else {
        ar2VR = !ar2VR;
        renderAr(2);
        salvarEstadoLocal();
        try {
            await enviarComando("/ar", { id: 2, ligar: ar2VR, temperatura: tempAr2 });
            showToast(ar2VR ? "Ar 02 ligado!" : "Ar 02 desligado!");
        } catch (erro) {
            ar2VR = !ar2VR;
            renderAr(2);
            salvarEstadoLocal();
            showToast("Erro ao acionar Ar 02.", true);
        }
    }
}

function mudarTemp(id, delta) {
    marcarComandoRecente();
    if (id === 1) {
        tempAr1 = Math.min(TEMP_MAX, Math.max(TEMP_MIN, tempAr1 + delta));
        renderAr(1);
        salvarEstadoLocal();
        if (!ar1VR) return;

        clearTimeout(timerTemp1);
        timerTemp1 = setTimeout(async () => {
            try {
                await enviarComando("/ar", { id: 1, ligar: true, temperatura: tempAr1 });
                showToast(`Ar 01 ajustado para ${tempAr1}°C`);
            } catch (erro) {
                showToast("Erro ao mudar temperatura do Ar 01.", true);
            } finally {
                timerTemp1 = null;
            }
        }, 600);
    } else {
        tempAr2 = Math.min(TEMP_MAX, Math.max(TEMP_MIN, tempAr2 + delta));
        renderAr(2);
        salvarEstadoLocal();
        if (!ar2VR) return;

        clearTimeout(timerTemp2);
        timerTemp2 = setTimeout(async () => {
            try {
                await enviarComando("/ar", { id: 2, ligar: true, temperatura: tempAr2 });
                showToast(`Ar 02 ajustado para ${tempAr2}°C`);
            } catch (erro) {
                showToast("Erro ao mudar temperatura do Ar 02.", true);
            } finally {
                timerTemp2 = null;
            }
        }, 600);
    }
}

function monitoramento() {
    const modal = document.getElementById("modalCamera");
    const imgStream = document.getElementById("streamCamera");

    imgStream.onerror = () => {
        showToast("Câmera indisponível no momento.", true);
    };

    imgStream.src = IP_ESP32_CAM;
    modal.style.display = "flex";
}

function fecharMonitoramento() {
    const modal = document.getElementById("modalCamera");
    const imgStream = document.getElementById("streamCamera");
    imgStream.onerror = null;
    imgStream.src = "";
    modal.style.display = "none";
}

window.onclick = function(event) {
    const modal = document.getElementById("modalCamera");
    if (event.target === modal) {
        fecharMonitoramento();
    }
};

function voltar() {
    salvarEstadoLocal();
    window.location.href = "../index.html";
}

renderPorta();
renderLuz();
renderAr(1);
renderAr(2);

atualizarStatus();
window.addEventListener('esp32:statusAtualizado', (event) => {
    const { nomeSala: salaAtualizada, estado } = event.detail || {};
    if (!estado || salaAtualizada !== tituloFormatado) return;

    marcarComandoRecente();
    portaVR = estado.porta;
    luzVR = estado.iluminacao;
    ar1VR = estado.ar1[0];
    tempAr1 = estado.ar1[1];
    ar2VR = estado.ar2[0];
    tempAr2 = estado.ar2[1];

    renderPorta();
    renderLuz();
    renderAr(1);
    renderAr(2);
    salvarEstadoLocal();
    setConexaoStatus(true);
});

setInterval(atualizarStatus, 5000);
