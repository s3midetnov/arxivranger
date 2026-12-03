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

const MATH = {
  AC: "Commutative Algebra", AG: "Algebraic Geometry", AP: "Analysis of PDEs", AT: "Algebraic Topology",
  CA: "Classical Analysis and ODEs", CO: "Combinatorics", CT: "Category Theory", CV: "Complex Variables",
  DG: "Differential Geometry", DS: "Dynamical Systems", FA: "Functional Analysis", GM: "General Mathematics",
  GN: "General Topology", GR: "Group Theory", GT: "Geometric Topology", HO: "History and Overview",
  IT: "Information Theory", KT: "K-Theory and Homology", LO: "Logic", MG: "Metric Geometry",
  MP: "Mathematical Physics", NA: "Numerical Analysis", NT: "Number Theory", OA: "Operator Algebras",
  OC: "Optimization and Control", PR: "Probability", QA: "Quantum Algebra", RA: "Rings and Algebras",
  RT: "Representation Theory", SG: "Symplectic Geometry", SP: "Spectral Theory", ST: "Statistics Theory",
};
const PHYSICS = {
  "acc-ph": "Accelerator Physics", "ao-ph": "Atmospheric and Oceanic Physics", "app-ph": "Applied Physics",
  "atm-clus": "Atomic and Molecular Clusters", "atom-ph": "Atomic Physics", "bio-ph": "Biological Physics",
  "chem-ph": "Chemical Physics", "class-ph": "Classical Physics", "comp-ph": "Computational Physics",
  "data-an": "Data Analysis, Statistics and Probability", "ed-ph": "Physics Education", "flu-dyn": "Fluid Dynamics",
  "gen-ph": "General Physics", "geo-ph": "Geophysics", "hist-ph": "History and Philosophy of Physics",
  "ins-det": "Instrumentation and Detectors", "med-ph": "Medical Physics", optics: "Optics",
  "soc-ph": "Physics and Society", "space-ph": "Space Physics",
};
const ASTRO = {
  CO: "Cosmology and Nongalactic Astrophysics", EP: "Earth and Planetary Astrophysics", GA: "Astrophysics of Galaxies",
  HE: "High Energy Astrophysical Phenomena", IM: "Instrumentation and Methods for Astrophysics", SR: "Solar and Stellar Astrophysics",
};
const CONDMAT = {
  "dis-nn": "Disordered Systems and Neural Networks", "mes-hall": "Mesoscale and Nanoscale Physics",
  "mtrl-sci": "Materials Science", other: "Other Condensed Matter", "quant-gas": "Quantum Gases",
  soft: "Soft Condensed Matter", "stat-mech": "Statistical Mechanics", "str-el": "Strongly Correlated Electrons",
  "supr-con": "Superconductivity",
};
const NLIN = {
  AO: "Adaptation and Self-Organizing Systems", CD: "Chaotic Dynamics", CG: "Cellular Automata and Lattice Gases",
  PS: "Pattern Formation and Solitons", SI: "Exactly Solvable and Integrable Systems",
};
const QBIO = {
  BM: "Biomolecules", CB: "Cell Behavior", GN: "Genomics", MN: "Molecular Networks", NC: "Neurons and Cognition",
  OT: "Other Quantitative Biology", PE: "Populations and Evolution", QM: "Quantitative Methods",
  SC: "Subcellular Processes", TO: "Tissues and Organs",
};
const QFIN = {
  CP: "Computational Finance", EC: "Economics", GN: "General Finance", MF: "Mathematical Finance",
  PM: "Portfolio Management", PR: "Pricing of Securities", RM: "Risk Management",
  ST: "Statistical Finance", TR: "Trading and Market Microstructure",
};
const ECON = { EM: "Econometrics", GN: "General Economics", TH: "Theoretical Economics" };

export const TAXONOMY = {
  cs: { title: "Computer Science", subs: names("cs", CS) },
  stat: { title: "Statistics", subs: names("stat", { AP: "Applications", CO: "Computation", ME: "Methodology", ML: "Machine Learning", OT: "Other", TH: "Statistics Theory" }) },
  eess: { title: "Electrical Engineering & Systems Science", subs: names("eess", { AS: "Audio and Speech", IV: "Image and Video Processing", SP: "Signal Processing", SY: "Systems and Control" }) },
  math: { title: "Mathematics", subs: names("math", MATH) },
  physics: { title: "Physics", subs: names("physics", PHYSICS) },
  "astro-ph": { title: "Astrophysics", subs: names("astro-ph", ASTRO) },
  "cond-mat": { title: "Condensed Matter", subs: names("cond-mat", CONDMAT) },
  nlin: { title: "Nonlinear Sciences", subs: names("nlin", NLIN) },
  "q-bio": { title: "Quantitative Biology", subs: names("q-bio", QBIO) },
  "q-fin": { title: "Quantitative Finance", subs: names("q-fin", QFIN) },
  econ: { title: "Economics", subs: names("econ", ECON) },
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
