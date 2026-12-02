// Pequenos comportamentos progressivos (o sistema funciona sem JavaScript).
document.addEventListener('DOMContentLoaded', () => {
  // Confirmação antes de ações sensíveis: <form data-confirm="...">
  document.querySelectorAll('form[data-confirm]').forEach((f) => {
    f.addEventListener('submit', (e) => { if (!window.confirm(f.dataset.confirm)) e.preventDefault(); });
  });

  // Formulário de disponibilidade: alterna campos de data única / recorrente e calcula horário final
  const form = document.querySelector('#form-disponibilidade');
  if (form) {
    const modo = () => form.querySelector('input[name=modo]:checked').value;
    const atualizar = () => {
      form.querySelectorAll('[data-modo]').forEach((el) => el.classList.toggle('hidden', el.dataset.modo !== modo()));
      const ini = form.hora_inicio.value;
      const dur = parseInt(form.duracao.value, 10) || 0;
      const int = parseInt(form.intervalo.value, 10) || 0;
      const qtd = parseInt(form.qtd_turmas.value, 10) || 0;
      const out = document.querySelector('#previa-turmas');
      if (!/^\d{2}:\d{2}$/.test(ini) || !dur || !qtd) { out.textContent = ''; return; }
      let m = parseInt(ini.slice(0, 2), 10) * 60 + parseInt(ini.slice(3), 10);
      const f = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}h${String(x % 60).padStart(2, '0')}`;
      const partes = [];
      for (let i = 1; i <= qtd; i++) { partes.push(`${i}ª turma ${f(m)}–${f(m + dur)}`); m += dur + int; }
      out.textContent = `${partes.join(' · ')}  (término: ${f(m - int)})`;
    };
    form.addEventListener('input', atualizar);
    form.addEventListener('change', atualizar);
    atualizar();
  }

  // Bloqueio com reserva: mostra justificativa apenas quando o cancelamento for escolhido
  const acao = document.querySelectorAll('input[name=acao_reserva]');
  if (acao.length) {
    const box = document.querySelector('#box-justificativa');
    const upd = () => box.classList.toggle('hidden', !document.querySelector('input[name=acao_reserva][value=cancelar]').checked);
    acao.forEach((a) => a.addEventListener('change', upd));
    upd();
  }

  // Máscara simples de CNPJ
  document.querySelectorAll('input[data-mask=cnpj]').forEach((el) => {
    el.addEventListener('input', () => {
      const d = el.value.replace(/\D/g, '').slice(0, 14);
      el.value = d.replace(/^(\d{2})(\d)/, '$1.$2').replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1/$2').replace(/(\d{4})(\d)/, '$1-$2');
    });
  });
});

// Abas: no celular, rola a barra até a aba ativa
(() => {
  const ativa = document.querySelector('.abas a.ativa');
  if (ativa) { const nav = ativa.parentElement; nav.scrollLeft = ativa.offsetLeft - (nav.clientWidth - ativa.offsetWidth) / 2; }
})();

// Filtros que se aplicam ao trocar a opção (ex.: filial)
document.querySelectorAll('form[data-auto-submit] select').forEach((s) => s.addEventListener('change', () => s.form.submit()));
