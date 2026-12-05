const OPEN_FOOD_FACTS_URL = 'https://world.openfoodfacts.org/api/v2/product/';

function hasValidCheckDigit(barcode) {
  const digits = String(barcode || '');
  if (!/^(?:\d{8}|\d{12,14})$/.test(digits)) return false;
  const body = digits.slice(0, -1);
  const sum = Array.from(body).reverse().reduce((total, digit, index) =>
    total + Number(digit) * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(digits.at(-1));
}

function expandUpcE(barcode) {
  const digits = String(barcode || '');
  if (!/^[01]\d{7}$/.test(digits)) return null;

  const [numberSystem, ...rest] = digits;
  const data = rest.slice(0, 6).join('');
  const checkDigit = rest[6];
  const expandedBody = data[5] <= '2'
    ? `${numberSystem}${data.slice(0, 2)}${data[5]}0000${data.slice(2, 5)}`
    : data[5] === '3'
      ? `${numberSystem}${data.slice(0, 3)}00000${data.slice(3, 5)}`
      : data[5] === '4'
        ? `${numberSystem}${data.slice(0, 4)}00000${data[4]}`
        : `${numberSystem}${data.slice(0, 5)}0000${data[5]}`;
  const expanded = `${expandedBody}${checkDigit}`;
  return hasValidCheckDigit(expanded) ? expanded : null;
}

const isSupportedBarcode = (barcode) => hasValidCheckDigit(barcode) || Boolean(expandUpcE(barcode));

async function lookupBarcode(barcode, fetchImpl = fetch) {
  if (!isSupportedBarcode(barcode)) {
    throw Object.assign(new Error('Enter a valid product barcode.'), { status: 400 });
  }
  const catalogBarcodes = [...new Set([barcode, expandUpcE(barcode)].filter(Boolean))];
  let product = null;
  for (const catalogBarcode of catalogBarcodes) {
    const url = new URL(`${OPEN_FOOD_FACTS_URL}${encodeURIComponent(catalogBarcode)}.json`);
    url.searchParams.set('fields', 'code,product_name,product_name_en,brands,categories');
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': 'SmartBiz/1.0 (barcode product lookup)' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      throw Object.assign(new Error('The barcode catalog is temporarily unavailable.'), { status: 502 });
    }

    const result = await response.json();
    if (result?.status === 1 && result.product) {
      product = result.product;
      break;
    }
  }

  const englishName = typeof product?.product_name_en === 'string' ? product.product_name_en.trim() : '';
  const localName = typeof product?.product_name === 'string' ? product.product_name.trim() : '';
  const name = englishName || localName;
  if (!name) return null;

  return {
    name: name.slice(0, 150),
    brand: (typeof product.brands === 'string' ? product.brands : '').split(',')[0].trim().slice(0, 100),
    categories: (typeof product.categories === 'string' ? product.categories : '')
      .split(',').map((category) => category.trim()).filter(Boolean).slice(0, 8),
  };
}

module.exports = { expandUpcE, hasValidCheckDigit, isSupportedBarcode, lookupBarcode };
