import { DrizzleItemCatalogAdminStore, getArsRate, getFxRate } from '@levelup/db';
import { resolveVendorRate } from '@levelup/engine';
import { getDb } from '../../../lib/db';
import { requireSession } from '../../../lib/session';
import { mxn } from '../../../lib/format';
import { renameItem, setActiveVendor, setItemMinQuantity, setItemPrice, toggleItemActive } from './actions';

export const dynamic = 'force-dynamic';

const KIND_LABEL: Record<'gift' | 'membership', string> = { gift: 'Artículo', membership: 'Membresía' };
const VENDOR_LABEL: Record<'rocketpass' | 'sixoff', string> = { rocketpass: 'RocketPass', sixoff: 'SixoFF' };

function stockLabel(stockByRegion: Record<string, number>): string {
  const entries = Object.entries(stockByRegion);
  if (entries.length === 0) return '—';
  return entries.map(([region, qty]) => `${region}: ${qty}`).join(' · ');
}

export default async function ArticulosAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ motivo?: string; sku?: string; max?: string }>;
}) {
  await requireSession();
  const { motivo, sku: motivoSku, max: motivoMax } = await searchParams;

  const db = getDb();
  const [items, arsRate, usdRate] = await Promise.all([
    new DrizzleItemCatalogAdminStore(db).listItemsForAdmin(),
    getArsRate(db),
    getFxRate(db),
  ]);

  return (
    <>
      <h1 style={{ marginBottom: 0 }}>Artículos (RocketPass + SixoFF)</h1>
      <p className="subtitle">
        6 productos reales — SixoFF es un respaldo de envío para los mismos artículos, no un
        segundo catálogo. El catálogo se sincroniza solo desde cada proveedor; el costo se calcula
        solo (precio del proveedor en su moneda × tipo de cambio de <a href="/ajustes">Ajustes</a>{' '}
        — ahora mismo {arsRate} MXN por ARS, {usdRate} MXN por USD). Tú escribes el precio al
        cliente de cada artículo (uno solo, sin importar qué proveedor lo envíe) y eliges cuál
        proveedor está activo para cada uno.
      </p>

      {motivo === 'min_excede_max' && (
        <div className="alert bad">
          No se guardó: la compra mínima de <b>{motivoSku}</b> no puede ser mayor que su compra
          máxima actual (<b>{motivoMax}</b>, reportada por el proveedor). Revisa la columna "Compra
          máxima" antes de intentar de nuevo.
        </div>
      )}

      {items.length === 0 && (
        <div className="alert warn">
          Todavía no hay nada sincronizado. Revisa que <code>ROCKETPASS_API_KEY</code> y/o{' '}
          <code>SIXOFF_API_KEY</code> estén configuradas y que el worker haya corrido al menos una
          sincronización.
        </div>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Nombre en la tienda</th>
              <th>Tipo</th>
              <th className="num">Precio al cliente</th>
              <th>Estado</th>
              <th />
              <th>Proveedores sincronizados</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const activeSource = item.sources.find((s) => s.vendor === item.activeVendor) ?? null;
              const costMxnCents = activeSource
                ? Math.round(
                    activeSource.vendorCostAmount *
                      resolveVendorRate(activeSource.vendorCostCurrency as 'ARS' | 'USD', { arsRate, usdRate }) *
                      100,
                  )
                : null;
              const marginMxnCents =
                item.priceMxnCents == null || costMxnCents == null ? null : item.priceMxnCents - costMxnCents;
              const marginPct =
                marginMxnCents != null && item.priceMxnCents ? (marginMxnCents / item.priceMxnCents) * 100 : null;

              return (
                <tr key={item.canonicalKey}>
                  <td>
                    <form action={renameItem} className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                      <input type="hidden" name="canonicalKey" value={item.canonicalKey} />
                      <input
                        name="displayName"
                        defaultValue={item.displayName}
                        className="mono"
                        style={{ maxWidth: 180 }}
                      />
                      <button className="btn sm" type="submit">
                        Guardar
                      </button>
                    </form>
                  </td>
                  <td>{KIND_LABEL[item.kind]}</td>
                  <td className="num">
                    <form
                      action={setItemPrice}
                      className="row"
                      style={{ gap: 6, flexWrap: 'nowrap', justifyContent: 'flex-end' }}
                    >
                      <input type="hidden" name="canonicalKey" value={item.canonicalKey} />
                      <input
                        name="priceMxn"
                        type="number"
                        step="0.01"
                        min="0"
                        defaultValue={item.priceMxnCents != null ? (item.priceMxnCents / 100).toFixed(2) : ''}
                        placeholder="sin precio"
                        className="mono"
                        style={{ maxWidth: 100 }}
                      />
                      <button className="btn sm" type="submit">
                        Guardar
                      </button>
                    </form>
                    {marginMxnCents != null && (
                      <div style={{ marginTop: 4 }}>
                        <small className={marginMxnCents < 0 ? 'bad' : 'ok'}>
                          Ganancia: {mxn(marginMxnCents)} ({marginPct!.toFixed(1)}%)
                        </small>
                      </div>
                    )}
                  </td>
                  <td>
                    {item.priceMxnCents == null ? (
                      <span className="badge warn">Falta precio</span>
                    ) : item.active ? (
                      <span className="badge ok">A la venta</span>
                    ) : (
                      <span className="badge muted">Apagado</span>
                    )}
                  </td>
                  <td>
                    <form action={toggleItemActive}>
                      <input type="hidden" name="canonicalKey" value={item.canonicalKey} />
                      <input type="hidden" name="active" value={String(!item.active)} />
                      <button className="btn sm" type="submit">
                        {item.active ? 'Apagar' : 'Activar'}
                      </button>
                    </form>
                  </td>
                  <td>
                    <table className="table-nested">
                      <tbody>
                        {item.sources.map((source) => {
                          const isActive = source.vendor === item.activeVendor;
                          return (
                            <tr key={source.sku}>
                              <td>
                                <span className={`badge ${isActive ? 'ok' : 'muted'}`}>
                                  {VENDOR_LABEL[source.vendor]}
                                  {isActive ? ' (activo)' : ''}
                                </span>
                              </td>
                              <td style={{ color: 'var(--muted)' }}>
                                {source.sku}
                                <br />
                                <small>{source.vendorItemName}</small>
                              </td>
                              <td className="num" style={{ color: 'var(--muted)' }}>
                                ${source.vendorCostAmount.toFixed(source.vendorCostCurrency === 'USD' ? 4 : 2)}{' '}
                                {source.vendorCostCurrency}
                              </td>
                              <td className="num">
                                <form
                                  action={setItemMinQuantity}
                                  className="row"
                                  style={{ gap: 6, flexWrap: 'nowrap', justifyContent: 'flex-end' }}
                                >
                                  <input type="hidden" name="sku" value={source.sku} />
                                  <input
                                    name="minQuantity"
                                    type="number"
                                    step="1"
                                    min="1"
                                    defaultValue={source.minQuantity}
                                    className="mono"
                                    style={{ maxWidth: 60 }}
                                    title="Compra mínima"
                                  />
                                  <button className="btn sm" type="submit">
                                    Guardar
                                  </button>
                                </form>
                              </td>
                              <td className="num" style={{ color: 'var(--muted)' }}>
                                máx. {source.maxQuantity}
                              </td>
                              <td>{stockLabel(source.stockByRegion)}</td>
                              <td>
                                {source.vendorAvailable ? (
                                  <span className="badge ok">Disponible</span>
                                ) : (
                                  <span className="badge bad">No disponible</span>
                                )}
                              </td>
                              <td>
                                {!isActive && (
                                  <form action={setActiveVendor}>
                                    <input type="hidden" name="canonicalKey" value={item.canonicalKey} />
                                    <input type="hidden" name="vendor" value={source.vendor} />
                                    <button className="btn sm" type="submit">
                                      Usar {VENDOR_LABEL[source.vendor]}
                                    </button>
                                  </form>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
