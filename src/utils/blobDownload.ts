export async function downloadFileViaBlob(
  url: string,
  filename: string,
): Promise<void> {
  if (url.startsWith('data:')) {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return;
  }

  const res = await fetch(url, {
    method: 'GET',
    credentials: 'same-origin',
  });

  if (!res.ok) {
    throw new Error(
      `Nie udało się pobrać pliku (HTTP ${res.status}). Odśwież stronę lub wygeneruj materiał ponownie.`,
    );
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    throw new Error(
      'Serwer lub proxy zwróciło stronę HTML zamiast pliku multimedialnego. Odśwież okno aplikacji i spróbuj ponownie.',
    );
  }

  const blob = await res.blob();
  if (blob.size === 0) {
    throw new Error('Pobrany plik jest pusty (0 bajtów).');
  }

  if ((blob.type || '').toLowerCase().includes('text/html') || blob.size < 65_536) {
    const head = (await blob.slice(0, 256).text()).trim().toLowerCase();
    if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
      throw new Error(
        'Bramka sesji zwróciła stronę HTML zamiast pliku multimedialnego. Odśwież kartę i spróbuj ponownie.',
      );
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 2000);
}
