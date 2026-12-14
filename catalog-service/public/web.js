// The web describes inventory membership. Service dependencies stay on the Map.
const web = (() => {
  const graph = document.getElementById("webGraph");
  const panel = document.getElementById("webInspector");
  const search = document.getElementById("webSearch");
  const narrow = matchMedia("(max-width: 980px)");
  let selected = "";
  let section = "services";

  const paths = {
    network: '<path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/>',
    location: '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2.7"/>',
    server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h1M6 17.5h1"/>',
    app: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 9h18M9 9v12"/>',
    arrow: '<path d="m9 6 6 6-6 6"/>'
  };
  const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24" class="icon">${paths[name]}</svg>`;
  const count = (n, noun) => n + " " + noun + (n === 1 ? "" : "s");
  const serviceIcon = s => s.icon_url
    ? `<img src="${esc(iconSrc(s.icon_url))}" alt="" onerror="this.remove()">`
    : icon("app");
  const status = host => {
    const state = host.status === "unknown" ? "No metrics" : host.status === "up" ? "Online" : host.status;
    return `<span class="web-status" data-status="${esc(host.status)}" title="${esc(state)}" aria-label="${esc(state)}"></span>`;
  };

  function hostNode(host) {
    const icons = host.services.filter(s => s.icon_url).slice(0, 4);
    const counts = [count(host.services.length, "service")];
    if (host.containerCount != null) counts.push(count(host.containerCount, "container"));
    return `<button class="web-host" data-machine="${esc(host.name)}" aria-pressed="${host.name === selected}">
      <span class="web-host-label">${status(host)}<strong>${esc(host.name)}</strong>
        <span class="web-platform">${esc(host.platform || "")}</span>
      </span>
      <span class="web-host-data">${counts.join(" · ")}<span class="web-icons">${icons.map(serviceIcon).join("")}</span></span>
    </button>`;
  }

  // Each column uses the actual row heights, including wrapped labels and empty hosts.
  function drawLinks() {
    const svg = graph.querySelector("svg.web-links");
    if (!svg || graph.clientWidth === 0) return;
    const box = svg.getBoundingClientRect();
    const links = [];
    function connect(a, b, active) {
      const start = a.getBoundingClientRect(), end = b.getBoundingClientRect();
      const x = start.right - box.left, y = start.top + start.height / 2 - box.top;
      const u = end.left - box.left, v = end.top + end.height / 2 - box.top;
      const bend = (u - x) * .55;
      links.push(`<g class="${active ? "chosen" : ""}"><path d="M${x} ${y} C${x+bend} ${y} ${u-bend} ${v} ${u} ${v}"/>
        <circle cx="${x}" cy="${y}" r="3"/><circle cx="${u}" cy="${v}" r="3"/></g>`);
    }
    for (const cluster of graph.querySelectorAll(".web-cluster")) {
      const place = cluster.querySelector(".web-place");
      connect(graph.querySelector(".web-root"), place, !!cluster.querySelector('[aria-pressed="true"]'));
      for (const node of cluster.querySelectorAll(".web-host")) {
        connect(place, node, node.dataset.machine === selected);
      }
    }
    svg.innerHTML = links.join("");
  }
  new ResizeObserver(drawLinks).observe(graph);

  function machinePanel(host, query) {
    const containers = ctrs?.hosts.find(h => h.name === host.name);
    const unlinked = containers?.containers.filter(c => !c.service).length || 0;
    const services = host.services;
    const filtered = services.filter(s => searchText(s).includes(query));
    const list = filtered.length ? filtered : services;
    const serviceRows = list.map(s => `<a class="web-item" href="#${encodeURIComponent(s.id)}">
      ${serviceIcon(s)}<span>${esc(s.title || s.name)}</span>
      ${s.status === "running" ? "" : `<small class="st-${esc(s.status)}">${esc(s.status)}</small>`}${icon("arrow")}
    </a>`).join("");
    const containerRows = containers?.containers.map(c =>
      `<div class="web-item"><span>${esc(c.name)}</span><small>${esc(fmtMem(c.memMB))}</small></div>`).join("");
    const state = host.status === "unknown" ? "No metrics" : host.status === "up" ? "Online" : host.status;
    const scroll = panel.dataset.host === host.name && panel.dataset.section === section
      ? panel.querySelector(".web-items")?.scrollTop : 0;
    panel.dataset.host = host.name;
    panel.dataset.section = section;
    panel.innerHTML = `<div class="web-info">
      <button class="web-return">↑ All machines</button>
      <h3>${icon("server")}${esc(host.name)}<small>${status(host)}${esc(state)}</small></h3>
      <p>${[host.location, host.platform].filter(Boolean).map(esc).join(" · ")}</p>
      ${health(host)}
    </div>
    <div class="web-switch">
      <button data-section="services" aria-pressed="${section === "services"}">Services <span>${list.length}</span></button>
      <button data-section="containers" aria-pressed="${section === "containers"}">Containers <span>${containers?.count ?? "–"}</span></button>
    </div>
    ${section === "services" && unlinked ? `<button class="web-coverage" data-unlinked>View ${count(unlinked,"running container")} without a service link →</button>` : ""}
    <div class="web-items">${section === "services"
      ? serviceRows || '<p>No services listed for this machine.</p>'
      : containerRows || `<p>${ctrs ? "No containers reported." : "Loading containers…"}</p>`}</div>`;
    panel.querySelector(".web-items").scrollTop = scroll || 0;
  }

  function render() {
    const services = onMap();
    const query = search.value.trim().toLowerCase();
    const hosts = servers().map(host => ({
      ...host,
      services: services.filter(s => s.host === host.name)
    })).filter(h => [h.name, h.platform, h.location].join(" ").toLowerCase().includes(query)
      || h.services.some(s => searchText(s).includes(query)));
    const total = hosts.reduce((sum, h) => sum + h.services.length, 0);
    $("#webTotals").textContent = count(hosts.length, "machine") + " · " + count(total, "service");
    panel.hidden = !hosts.length;
    if (!hosts.length) {
      graph.innerHTML = '<p class="empty">No matching machines or services</p>';
      return;
    }
    const current = hosts.find(h => h.name === selected) || hosts[0];
    selected = current.name;
    const groups = new Map();
    for (const host of hosts) {
      const location = host.location || "Unspecified";
      if (!groups.has(location)) groups.set(location, []);
      groups.get(location).push(host);
    }
    const focused = document.activeElement;
    graph.innerHTML = `<svg class="web-links" aria-hidden="true"></svg>
      <div class="web-root">${icon("network")}Homelab</div>
      <div class="web-branches">${Array.from(groups, ([place, machines]) =>
        `<div class="web-cluster">
          <div class="web-place">${icon("location")}${esc(place)}</div>
          <div class="web-nodes">${machines.map(hostNode).join("")}</div>
        </div>`).join("")}</div>`;
    machinePanel(current, query);
    drawLinks();
    if (focused?.dataset.machine) {
      graph.querySelector(`[data-machine="${CSS.escape(focused.dataset.machine)}"]`)?.focus({preventScroll:true});
    }
    if (focused?.matches("[data-section],[data-unlinked]")) panel.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
  }

  function select(name) {
    selected = name;
    section = "services";
    history.replaceState(null, "", "#web/" + encodeURIComponent(name));
    render();
    if (narrow.matches) {
      panel.focus({preventScroll:true});
      panel.scrollIntoView({block:"start"});
    }
  }
  graph.addEventListener("click", event => {
    const button = event.target.closest("[data-machine]");
    if (button) select(button.dataset.machine);
  });
  panel.addEventListener("click", event => {
    if (event.target.closest(".web-return")) {
      graph.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
      graph.scrollIntoView({block:"start"});
      return;
    }
    const button = event.target.closest("[data-section],[data-unlinked]");
    if (!button) return;
    section = button.dataset.section || "containers";
    render();
  });
  search.addEventListener("input", () => {
    section = "services";
    render();
  });
  search.addEventListener("keydown", event => {
    if (event.key === "Enter" && !panel.hidden) select(selected);
  });
  return {render, open(name) {
    selected = name;
    section = "services";
    search.value = "";
  }};
})();
