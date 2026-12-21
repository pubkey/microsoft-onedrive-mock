# Differences between the mock and the real OneDrive API

How `microsoft-onedrive-mock` 1.0.8 differed from the real Microsoft Graph API.

**Status:** all points below are fixed in the version after 1.0.8. The "Mock" columns describe 1.0.8. `test/real_api_parity.test.ts` checks most of them and passes on the mock and on the real API, in Node.js and in Chromium. See [Known remaining differences](#known-remaining-differences).

- **Tested:** 2026-12-21, mock 1.0.8 against `https://graph.microsoft.com/v1.0`.
- **How:** the same script sent about 100 different requests to both, once from Node.js and once from Chromium. Both runs against the real API gave the same results, except for what browsers hide.
- **Account:** a personal OneDrive (`driveType: personal`). OneDrive for Business and SharePoint were not tested and can behave differently.
- **Not tested:** `createLink`, `invite`, `checkout`, `checkin`, `restoreVersion`, special folders and subscriptions.

## Priority 1: hides bugs in the RxDB replication

### 1. The `Date` header must not be readable in browsers

The mock lists `Date` in `Access-Control-Expose-Headers`. The real API does not, so `headers.get('date')` is `null` in browsers. Real value of the header:

```
ETag, Location, Preference-Applied, Content-Range, request-id, client-request-id, ReadWriteConsistencyToken, Retry-After, SdkVersion, WWW-Authenticate, DPoP-Nonce, x-ms-client-gcc-tenant, X-Planner-Operationid, x-ms-permissions-recommendations, Rate-Limit-Reason
```

**Change:** use exactly this list in `src/index.ts`. The preflight response has status 200, not 204.

**Effect on RxDB:** `isTransactionTimedOut()` needs the `Date` header. If a client stops while it holds the lock in `transaction.json`, the lock can never expire in browsers and all later syncs fail. This was found in a real OneDrive folder: the lock was still there after 10 minutes.

### 2. `$filter` on `lastModifiedDateTime` is not supported

| `$filter` on `/children` | Real API | Mock |
|---|---|---|
| `lastModifiedDateTime ge '2026-…Z'` (used by RxDB) | 400 `BadRequest`, "Invalid filter clause: A binary operator with incompatible types was detected…" | 200 |
| `lastModifiedDateTime ge 2026-…Z` (without quotes) | 400 `invalidRequest`, "Invalid request" | 200 |
| `name eq 'a.json'` | 200, filtered | 400 |
| Unknown field | 400 `notSupported`, "Operation not supported" | 400 `invalidRequest` |

`gt` behaves like `ge`.

**Change:** return these errors, and support `name eq`.

**Effect on RxDB:** the first pull has no filter and works. Every pull with a checkpoint sends the first form and gets a 400.

### 3. Names must be unique in a folder

The mock creates a second item with the same name. The real API compares names without case and returns 409 `nameAlreadyExists`, "Name already exists".

| Request | Real API | Mock |
|---|---|---|
| `POST /children`, `conflictBehavior: fail` | 409 | 201 |
| `POST /children` without `conflictBehavior` | 409 | 201 |
| Same name in different case (`DUP.json`) | 409 | 201 |
| `conflictBehavior: rename` | 201, new name `dup 1.json` | 201, same name |
| `PATCH` to the name of another item | 409 | 200 |
| `GET` by path in different case | 200 | 404 |

This applies to files and folders.

### 4. `If-Match`

| Request | Real API | Mock |
|---|---|---|
| `PUT …/content`, old eTag | 412 `notAllowed`, "ETag does not match current item's value" | 412 `PreconditionFailed` |
| `PATCH`, old eTag | **412** `resourceModified` | **409** `preconditionFailed` |
| `DELETE`, old eTag | **412** `resourceModified` | **409** `preconditionFailed` |
| `PUT …/content`, current cTag | 200 | 412 |
| `PUT …/content`, `*` | 412 `notAllowed` | 412 `PreconditionFailed` |

Message of `resourceModified`: "The resource has changed since the caller last read it; usually an eTag mismatch".

**Change:** also correct `test/etag.test.ts` lines 91 and 131, which expect 409.

### 5. Downloads

- `GET /items/{id}/content` returns **302** with a `Location` header, not the content. After following it, the response has an `ETag` header that browsers can read.
- Items contain `@microsoft.graph.downloadUrl`, also in listings. The mock never returns it.
- The download URL works without a token. **With an `Authorization` header it returns 401** `unauthenticated`, "Unauthenticated".
- `$select=@microsoft.graph.downloadUrl` returns no URL. `$select=content.downloadUrl` returns it as `@microsoft.graph.downloadUrl`.
- `If-None-Match` with the current eTag (item) or cTag (`/content`) returns 304. The mock ignores it.

**Change:** add a download route outside of the auth check, redirect to it, and reject requests to it that have an `Authorization` header.

Following the redirect with `fetch()` works in Chromium, although Microsoft's documentation says it does not work in browsers.

## Priority 2: requests that clients use often

### 6. Item format

| | Real API | Mock |
|---|---|---|
| `eTag` | `"{GUID},1"` | `W/"1"` |
| `cTag` | `"c:{GUID},1"` | `"cTag-1"` |
| Time | `2026-12-21T14:14:36Z`, seconds only | With milliseconds |
| `id` | `ABC123!sabc123` | Without `!` |
| Hash | `quickXorHash` | `sha1Hash` |

- **`cTag`** does not change on a rename. The mock changes it.
- **`content`** is internal data, but the mock returns it in items and listings. Remove it, and also do not send back `@microsoft.graph.conflictBehavior`.
- **Missing fields:** `webUrl`, `createdBy`, `lastModifiedBy`, `fileSystemInfo`, `isAuthoritative`, `@odata.context`, and `driveId`, `driveType`, `path` in `parentReference`. Folders have no `cTag`.
- **MIME type** always comes from the extension of the name: `application/json` for `.json`. The `Content-Type` header of an upload is ignored. Without an extension it is `application/octet-stream`.

Because times only have seconds, many files share the same `lastModifiedDateTime`. This matters for checkpoints.

### 7. Listings

- The default order is by name. The mock uses the order of creation.
- `$orderby=name` and `name desc` sort by name. The mock always sorts by time.
- `$orderby=size` returns 501 `notSupported`, `createdDateTime` returns 400 `notSupported`.
- `$orderby=lastModifiedDateTime asc,name asc` works, as in the mock.
- `$top=0` returns no `@odata.nextLink`.
- The parameter in `@odata.nextLink` is `$skiptoken` in lower case.
- Items contain `@odata.etag`, also when `$select` is used.
- Children of a file: 422 `notSupported`, "Children cannot be listed from an item that is not a folder". Malformed folder id: 400 `invalidRequest`. The mock returns 200 for both.

### 8. `$batch`

| Case | Real API | Mock |
|---|---|---|
| No token | 401 `InvalidAuthenticationToken` | 200 |
| More than 20 requests | 400 "Number of requests inside batch exceed the limit." | 200 |
| Duplicate ids | 400 "Request Id 1 has to be unique in a batch." | 200 |
| Empty `requests` | 400 "Invalid batch payload format." | 200 |
| `/content` inside a batch | 302 with `Location` | 200 with the content |
| `$select` inside a batch | Applied | Ignored, because `batch.ts` sets `query: {}` |

The 400 errors have the code `BadRequest`. The parts must not contain CORS headers or `X-Powered-By`.

### 9. Errors

Every error contains `innerError` with `date`, `request-id` and `client-request-id`.

| Case | Real API | Mock |
|---|---|---|
| No token | 401 `InvalidAuthenticationToken`, "Access token is empty." | 401 `unauthenticated` |
| Invalid token | 401 `InvalidAuthenticationToken` | 401 `unauthenticated` |
| Item not found | 404 `itemNotFound`, "The resource could not be found." | "Item not found" |
| Malformed id | 400 `invalidRequest`, "Invalid request" | 404 |
| Create in a malformed parent id | 500 `generalException` | 404 |
| Invalid JSON | 400 `BadRequest`, "Unable to read JSON request payload…" | 400 `invalidRequest` |
| Unknown route | 400 `BadRequest`, "Resource not found for the segment 'x'." | 404, HTML page |
| Invalid character in the name | 400 `invalidRequest`, "The provided name contains invalid character ':'." | 201 |
| `? * < > " \ \|` in the name, leading or trailing spaces, trailing dot | 400 `invalidRequest` | 201 |
| Name missing | 400 `invalidRequest`, "The item must have a name." | 201 |

### 10. Response headers

- `POST /children` and `GET` with `$select` return an `ETag` header. `GET` of an item without `$select` and `PUT …/content` do not.
- `POST /children` returns a `Location` header.
- Items and listings have `Cache-Control: no-store, no-cache, max-age=0, private`.

## Priority 3: missing or incomplete functions

- **Nested paths:** `PUT /items/{id}:/a/b/file.json:/content` creates the folders. The mock returns 404, also for `GET`.
- **Content by path:** `GET /items/{id}:/{name}:/content` works on the real API and returns 404 in the mock.
- **Upload sessions:** the real API stores the uploaded bytes and returns 201. The mock returns 200 and stores an empty file. The creation response also contains `nextExpectedRanges`.
- **Copy:** the mock returns 202 but never creates the copy. The body of the 202 is empty on the real API.
- **Deleting a folder** also deletes its children. The mock still returns them.
- **Missing routes:** `GET /me/drive` and `GET /items/{id}/delta`.

## Already equal

- New files appear in listings immediately.
- The eTag changes on every write, also when the content is identical, and on a rename.
- An empty `PUT` creates an empty file with size 0.
- `$skip` and `$count` return 400 with the same message.
- `delta?token=latest` returns no items.
- File names with special characters.

## Known remaining differences

- **`If-Match` is not safe for simultaneous writes on the real API.** With two writes at the same time and the same eTag, both returned 200 with the same new eTag for 2 of 24 files. In other cases the second write got a 409 `resourceModified` instead of the 412. The mock always accepts exactly one write and returns 412 for the others. RxDB uses such a write to take its lock, so two clients can hold the lock at the same time.
- **Copy:** the mock copies immediately, the real API in the background. The monitor URL does not work in the mock.
- **Fields:** `commentSettings`, `sharepointIds` and `siteId` are missing, and `folder.view` and `createdBy` have fixed values.
- **`Content-Type` and `Cache-Control`** of some responses have a different value.
- **Search** finds new files immediately. The real API needs time to index them.

## Tests

The other test files were not run against the real API, because they create files in the root folder and do not delete all of them. Before `npm run test:real` is used, they should create everything in one test folder and delete it at the end, like `test/real_api_parity.test.ts`.
