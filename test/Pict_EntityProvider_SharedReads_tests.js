/**
* Unit tests for in-flight read sharing on the Meadow entity provider.
*
* The record and record-set caches fill only when a response arrives, so callers asking for the same record at the
* same moment used to miss the cache together and each send a request. Reads in flight are now shared: callers that
* ask while a read is pending wait on it. A read started before a cache entry is expired is never handed to a caller
* that arrives after the expire. Each caller that joined a read gets its own copy of the result, and a read can only be
* joined for a limited time after it starts, so a request that hangs doesn't hold later callers.
*/

const Chai = require('chai');
const Expect = Chai.expect;

const libPict = require('../source/Pict.js');

/**
 * A pict whose REST reads are held until the test releases them.
 *
 * @param {(pURL: string) => any} fBodyFor - Response body for a URL.
 * @param {Record<string, any>} [pSettings] - Extra pict settings.
 * @return {{ Pict: any, Requests: Array<{ URL: string, Callback: Function }>, releaseAll: () => void, failAll: (pError: Error) => void }}
 */
function makeHeldPict(fBodyFor, pSettings)
{
	const tmpPict = new libPict(Object.assign({ Product: 'SharedReads', PictDefaultDownloadBatchSize: 50 }, pSettings || {}));
	const tmpRequests = [];
	tmpPict.EntityProvider.restClient =
		{
			getJSON: (pOptionsOrURL, fCallback) =>
			{
				const tmpURL = (typeof pOptionsOrURL === 'string') ? pOptionsOrURL : pOptionsOrURL.url;
				tmpRequests.push({ URL: tmpURL, Callback: fCallback });
			},
		};
	for (const tmpEntity of [ 'Book', 'Author' ])
	{
		tmpPict.EntityProvider.endpointCapabilityCache[tmpPict.EntityProvider._capabilityKey(tmpEntity, tmpPict.EntityProvider.options.urlPrefix)] = { SupportsQuery: false, Metadata: null };
	}
	const fDrain = (fAnswer) =>
	{
		while (tmpRequests.length > 0)
		{
			const tmpRequest = tmpRequests.shift();
			fAnswer(tmpRequest);
		}
	};
	return {
		Pict: tmpPict,
		Requests: tmpRequests,
		releaseAll: () => fDrain((pRequest) => pRequest.Callback(null, { statusCode: 200 }, fBodyFor(pRequest.URL))),
		failAll: (pError) => fDrain((pRequest) => pRequest.Callback(pError, undefined, undefined)),
	};
}

/**
 * @param {string} pURL
 * @return {any}
 */
function bookstoreBody(pURL)
{
	if (/\/Count\//.test(pURL))
	{
		return { Count: 2 };
	}
	const tmpRecord = pURL.match(/\/(Book|Author)\/(\d+)$/);
	if (tmpRecord)
	{
		return { [`ID${tmpRecord[1]}`]: Number(tmpRecord[2]), Title: `Title ${tmpRecord[2]}` };
	}
	return [ { IDBook: 1, Title: 'One' }, { IDBook: 2, Title: 'Two' } ];
}

/**
 * Let the provider's prune callbacks and capability lookups run.
 * @return {Promise<void>}
 */
function settle()
{
	return new Promise((fResolve) => setTimeout(fResolve, 5));
}

suite
(
	'Pict Entity Provider shared reads',
	() =>
	{
		test
		(
			'callers asking for the same record at once share one request, and all receive it',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				const tmpAnswers = [];
				for (let i = 0; i < 3; i++)
				{
					tmpHeld.Pict.EntityProvider.getEntity('Book', 7, (pError, pRecord) => tmpAnswers.push({ Error: pError, Record: pRecord }));
				}
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(1);
				tmpHeld.releaseAll();
				Expect(tmpAnswers.length).to.equal(3);
				tmpAnswers.forEach((pAnswer) => Expect(pAnswer.Record.Title).to.equal('Title 7'));

				// Once answered it is a cache hit: no new request.
				let tmpLater = null;
				tmpHeld.Pict.EntityProvider.getEntity('Book', 7, (pError, pRecord) =>
				{
					tmpLater = pRecord;
				});
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(0);
				Expect(tmpLater.Title).to.equal('Title 7');
			}
		);

		test
		(
			'different records, and the same id of different entities, are separate requests',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				tmpHeld.Pict.EntityProvider.getEntity('Book', 1, () => undefined);
				tmpHeld.Pict.EntityProvider.getEntity('Book', 2, () => undefined);
				tmpHeld.Pict.EntityProvider.getEntity('Author', 1, () => undefined);
				await settle();
				Expect(tmpHeld.Requests.map((pRequest) => pRequest.URL)).to.have.members([ '/1.0/Book/1', '/1.0/Book/2', '/1.0/Author/1' ]);
			}
		);

		test
		(
			'a failed read reaches every waiter, is not cached, and the next caller tries again',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				const tmpErrors = [];
				tmpHeld.Pict.EntityProvider.getEntity('Book', 3, (pError) => tmpErrors.push(pError));
				tmpHeld.Pict.EntityProvider.getEntity('Book', 3, (pError) => tmpErrors.push(pError));
				await settle();
				tmpHeld.failAll(new Error('connection reset'));
				Expect(tmpErrors.length).to.equal(2);
				tmpErrors.forEach((pError) => Expect(pError.message).to.equal('connection reset'));

				tmpHeld.Pict.EntityProvider.getEntity('Book', 3, () => undefined);
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(1);
			}
		);

		test
		(
			'a caller arriving after the cache entry is expired does not join a read started before the expire',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				tmpHeld.Pict.EntityProvider.getEntity('Book', 4, () => undefined);
				await settle();
				tmpHeld.Pict.EntityProvider.recordCache.Book.expire(4);
				tmpHeld.Pict.EntityProvider.getEntity('Book', 4, () => undefined);
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(2);
			}
		);

		test
		(
			'one throwing callback does not leave the other waiters unanswered, and its error still surfaces',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				let tmpAnswered = 0;
				tmpHeld.Pict.EntityProvider.getEntity('Book', 5, () =>
				{
					throw new Error('caller bug');
				});
				tmpHeld.Pict.EntityProvider.getEntity('Book', 5, () =>
				{
					tmpAnswered++;
				});
				await settle();
				Expect(() => tmpHeld.releaseAll()).to.throw('caller bug');
				Expect(tmpAnswered).to.equal(1);
			}
		);

		test
		(
			'callers asking for the same filtered set at once share one count and one page request',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				const tmpAnswers = [];
				for (let i = 0; i < 3; i++)
				{
					tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~9', (pError, pRecords) => tmpAnswers.push(pRecords));
				}
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(1, 'one count request');
				tmpHeld.releaseAll();
				await settle();
				tmpHeld.releaseAll();
				await settle();
				Expect(tmpAnswers.length).to.equal(3);
				tmpAnswers.forEach((pRecords) => Expect(pRecords.map((pRecord) => pRecord.Title)).to.deep.equal([ 'One', 'Two' ]));
			}
		);

		test
		(
			'sets with a different filter or read option are separate reads',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~9', () => undefined);
				tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~10', () => undefined);
				tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~9', () => undefined, '', { NoCount: true });
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(3);
			}
		);

		test
		(
			'each caller that joined a record read gets its own copy, so one caller changing it does not affect the others',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				const tmpRecords = [];
				for (let i = 0; i < 3; i++)
				{
					tmpHeld.Pict.EntityProvider.getEntity('Book', 8, (pError, pRecord) => tmpRecords.push(pRecord));
				}
				await settle();
				tmpHeld.releaseAll();
				Expect(tmpRecords.length).to.equal(3);
				Expect(tmpRecords[1]).to.not.equal(tmpRecords[0]);
				Expect(tmpRecords[2]).to.not.equal(tmpRecords[1]);
				tmpRecords[0].Title = 'Changed by the first caller';
				tmpRecords[1].Title = 'Changed by the second caller';
				Expect(tmpRecords[2].Title).to.equal('Title 8');
			}
		);

		test
		(
			'each caller that joined a set read gets its own copy of the records',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				const tmpSets = [];
				for (let i = 0; i < 2; i++)
				{
					tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~11', (pError, pRecords) => tmpSets.push(pRecords), '', { NoCount: true });
				}
				await settle();
				tmpHeld.releaseAll();
				await settle();
				Expect(tmpSets.length).to.equal(2);
				tmpSets[0].push({ IDBook: 99, Title: 'Added by the first caller' });
				tmpSets[0][0].Title = 'Changed by the first caller';
				Expect(tmpSets[1].map((pRecord) => pRecord.Title)).to.deep.equal([ 'One', 'Two' ]);
			}
		);

		test
		(
			'a read is only joined for a limited time after it starts; later callers send their own request',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody, { PictSharedReadWindowMs: 20 });
				const tmpAnswers = [];
				tmpHeld.Pict.EntityProvider.getEntity('Book', 9, (pError, pRecord) => tmpAnswers.push(pRecord));
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(1);
				await new Promise((fResolve) => setTimeout(fResolve, 40));
				tmpHeld.Pict.EntityProvider.getEntity('Book', 9, (pError, pRecord) => tmpAnswers.push(pRecord));
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(2, 'the second caller did not join the stalled read');
				tmpHeld.releaseAll();
				Expect(tmpAnswers.length).to.equal(2);
			}
		);

		test
		(
			'a set read in flight when its scope is cleared is not handed to a later caller',
			async () =>
			{
				const tmpHeld = makeHeldPict(bookstoreBody);
				tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~9', () => undefined, '', { Scope: 'Shelf' });
				await settle();
				tmpHeld.Pict.EntityProvider.clearScope('Shelf');
				tmpHeld.Pict.EntityProvider.getEntitySet('Book', 'FBV~IDAuthor~EQ~9', () => undefined, '', { Scope: 'Shelf' });
				await settle();
				Expect(tmpHeld.Requests.length).to.equal(2);
			}
		);
	}
);
