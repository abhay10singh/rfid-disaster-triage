// Vercel serverless entry point. vercel.json rewrites every /api/* request here; Express routes them.
import { createCloudApp } from '../cloud/app.js';

export default createCloudApp();
