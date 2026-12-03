// arXiv taxonomy used by the settings UI. Codes missing here but present in the data
// are appended automatically (see buildTree). Edit freely.
const CS = {
  AI: "Artificial Intelligence", AR: "Hardware Architecture", CC: "Computational Complexity",
  CE: "Computational Engineering", CG: "Computational Geometry", CL: "Computation and Language",
  CR: "Cryptography and Security", CV: "Computer Vision", CY: "Computers and Society",
  DB: "Databases", DC: "Distributed Computing", DL: "Digital Libraries", DM: "Discrete Mathematics",
  DS: "Data Structures and Algorithms", ET: "Emerging Technologies", FL: "Formal Languages",
  GL: "General Literature", GR: "Graphics", GT: "Game Theory", HC: "Human-Computer Interaction",
  IR: "Information Retrieval", IT: "Information Theory", LG: "Machine Learning", LO: "Logic in CS",
  MA: "Multiagent Systems", MM: "Multimedia", MS: "Mathematical Software", NA: "Numerical Analysis",
  NE: "Neural and Evolutionary Computing", NI: "Networking", OH: "Other CS", OS: "Operating Systems",
  PF: "Performance", PL: "Programming Languages", RO: "Robotics", SC: "Symbolic Computation",
  SD: "Sound", SE: "Software Engineering", SI: "Social and Information Networks", SY: "Systems and Control",
};
const names = (prefix, o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`${prefix}.${k}`, v]));
const list = (prefix, codes) => Object.fromEntries(codes.split(" ").map((c) => [`${prefix}.${c}`, `${prefix}.${c}`]));

export const TAXONOMY = {
  cs: { title: "Computer Science", subs: names("cs", CS) },
  stat: { title: "Statistics", subs: names("stat", { AP: "Applications", CO: "Computation", ME: "Methodology", ML: "Machine Learning", OT: "Other", TH: "Statistics Theory" }) },
  eess: { title: "Electrical Engineering & Systems Science", subs: names("eess", { AS: "Audio and Speech", IV: "Image and Video Processing", SP: "Signal Processing", SY: "Systems and Control" }) },
  math: { title: "Mathematics", subs: list("math", "AC AG AP AT CA CO CT CV DG DS FA GM GN GR GT HO IT KT LO MG MP NA NT OA OC PR QA RA RT SG SP ST") },
  physics: { title: "Physics", subs: list("physics", "acc-ph ao-ph app-ph atm-clus atom-ph bio-ph chem-ph class-ph comp-ph data-an ed-ph flu-dyn gen-ph geo-ph hist-ph ins-det med-ph optics soc-ph space-ph") },
  "astro-ph": { title: "Astrophysics", subs: list("astro-ph", "CO EP GA HE IM SR") },
  "cond-mat": { title: "Condensed Matter", subs: list("cond-mat", "dis-nn mes-hall mtrl-sci other quant-gas soft stat-mech str-el supr-con") },
  nlin: { title: "Nonlinear Sciences", subs: list("nlin", "AO CD CG PS SI") },
  "q-bio": { title: "Quantitative Biology", subs: list("q-bio", "BM CB GN MN NC OT PE QM SC TO") },
  "q-fin": { title: "Quantitative Finance", subs: list("q-fin", "CP EC GN MF PM PR RM ST TR") },
  econ: { title: "Economics", subs: list("econ", "EM GN TH") },
  // archives without subcategories
  "gr-qc": { title: "General Relativity & Quantum Cosmology", subs: { "gr-qc": "gr-qc" } },
  "hep-ex": { title: "High Energy Physics - Experiment", subs: { "hep-ex": "hep-ex" } },
  "hep-lat": { title: "High Energy Physics - Lattice", subs: { "hep-lat": "hep-lat" } },
  "hep-ph": { title: "High Energy Physics - Phenomenology", subs: { "hep-ph": "hep-ph" } },
  "hep-th": { title: "High Energy Physics - Theory", subs: { "hep-th": "hep-th" } },
  "math-ph": { title: "Mathematical Physics", subs: { "math-ph": "math-ph" } },
  "nucl-ex": { title: "Nuclear Experiment", subs: { "nucl-ex": "nucl-ex" } },
  "nucl-th": { title: "Nuclear Theory", subs: { "nucl-th": "nucl-th" } },
  "quant-ph": { title: "Quantum Physics", subs: { "quant-ph": "quant-ph" } },
};

/** Taxonomy completed with extra category codes seen in data. */
export function buildTree(extraCodes = []) {
  const tree = structuredClone(TAXONOMY);
  for (const code of extraCodes) {
    const group = code.includes(".") ? code.split(".")[0] : code;
    tree[group] ??= { title: group, subs: {} };
    tree[group].subs[code] ??= code;
  }
  return tree;
}
