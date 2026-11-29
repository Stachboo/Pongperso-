import { BlobNotFoundError, head } from '@vercel/blob';

export const CATALOGUE_PATH = 'riddims.json';

/** Une lecture de métadonnées par chemin coûte une opération simple sur Blob. */
export async function getCatalogueBlob() {
  try {
    const blob = await head(CATALOGUE_PATH);
    if (blob.pathname !== CATALOGUE_PATH || !blob.etag || blob.etag.startsWith('W/')) {
      throw new Error('Métadonnées du catalogue Blob invalides');
    }
    return blob;
  } catch (error) {
    if (error instanceof BlobNotFoundError) return null;
    throw error;
  }
}
