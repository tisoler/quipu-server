import { ConfigService } from '@nestjs/config';
import { SpacesService } from './spaces.service';

function servicioCon(env: Record<string, string>) {
  const config = {
    get: (nombre: string) => env[nombre],
  } as unknown as ConfigService;
  return new SpacesService(config);
}

describe('SpacesService', () => {
  const base = {
    DO_SPACES_ENDPOINT: 'https://nyc3.digitaloceanspaces.com',
    DO_SPACES_REGION: 'nyc3',
    DO_SPACES_KEY: 'key',
    DO_SPACES_SECRET: 'secret',
    DO_SPACES_BUCKET: 'bucket',
  };

  it('usa la URL pública configurada sin barra final', async () => {
    const servicio = servicioCon({
      ...base,
      DO_SPACES_PUBLIC_URL: 'https://cdn.example.com/',
    });
    const client = (servicio as any).client;
    client.send = jest.fn().mockResolvedValue({});
    const url = await servicio.subirFacturaPdf(1, 'archivo.pdf', Buffer.from('pdf'));
    expect(url).toBe('https://cdn.example.com/quipu/facturas/1/archivo.pdf');
  });

  it('arma la URL del bucket si DO_SPACES_PUBLIC_URL está vacía (Docker compose)', async () => {
    const servicio = servicioCon({ ...base, DO_SPACES_PUBLIC_URL: '' });
    const client = (servicio as any).client;
    client.send = jest.fn().mockResolvedValue({});
    const url = await servicio.subirFacturaPdf(1, 'archivo.pdf', Buffer.from('pdf'));
    expect(url).toBe('https://bucket.nyc3.digitaloceanspaces.com/quipu/facturas/1/archivo.pdf');
  });
});
