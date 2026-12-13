// A request's language is the language of the catalog row it points to. Each
// language is its own Publication row (same code and format), which is what the
// order list, packing-slip matching, handouts and inventory already key on.
export const REQUEST_LANGUAGES = ['CHT', 'ENG', 'JPN'];

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export async function editionFor(db, congregationId, publication, language) {
  if (publication.language === language) return publication;
  if (!REQUEST_LANGUAGES.includes(language)) throw fail('語言必須是 CHT、ENG 或 JPN');
  const key = { congregationId, code: publication.code, language, format: publication.format };
  const { name, category, hubGroup, issue, specialOrder, orderable, countable } = publication;
  // itemNumber, aliases and covers differ per language, so they are not copied.
  // An edition made for one request is not offered on the public form.
  return db.publication.upsert({
    where: { congregationId_code_language_format: key },
    create: { ...key, name, category, hubGroup, issue, specialOrder, orderable, requestable: false, countable, aliases: [] },
    update: {},
  });
}

// Fields to write when an existing request is moved to another language.
export async function languageChange(db, congregationId, request, language) {
  const current = await db.publication.findFirst({ where: { id: request.publicationId, congregationId } });
  if (!current) throw fail('找不到書刊', 404);
  if (current.language === language) return {};
  if (request.status === 'delivered' || await db.literatureDelivery.count({ where: { congregationId, requestId: request.id } })) {
    throw fail('已發放的申請不能改語言');
  }
  const next = await editionFor(db, congregationId, current, language);
  // What was ordered or received is the old language, so it must be ordered again.
  const requeue = ['ordered', 'received'].includes(request.status) ? { status: 'pending' } : {};
  return { publicationId: next.id, ...requeue };
}
