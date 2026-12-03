// Which encoder's vectors the app uses for the taste model. Must exist in data/embeddings.json
// (see pipeline/export_app.py). Switching encoders retrains from stored per-article vectors.
export const ENCODER = "sciembed";
