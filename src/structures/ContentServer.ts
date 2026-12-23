import { isNumeric } from "@oirnoir/util";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import FuzzySearch from "fuse.js";
import type { ConfigFile } from "../constants.ts";
import {
	type PrismaClient,
	type Video,
	VideoType
} from "../prisma/generated/prisma/client.ts";
import type { VideoAvailability } from "../prisma/generated/prisma/enums.ts";

function toURL(request: FastifyRequest) {
	return new URL(`${request.protocol}://${request.host}${request.url}`);
}

function logRequest(request: FastifyRequest, notFound = false) {
	const url = toURL(request);
	console.log(
		JSON.stringify({
			time: Date.now(),
			method: request.method,
			url: url.toString(),
			path: url.pathname,
			parameters: "params" in request ? request.params : null,
			connectingIp: request.headers["cf-connecting-ip"],
			notFound
		})
	);
}

const SEARCH_INDEX_TTL_MS = 60_000;

export class ContentServer {
	//private models: Models;
	private server: FastifyInstance;
	//private config: ConfigFile;
	private searcher: FuzzySearch<Video> | null = null;
	private searchIndexBuiltAt = 0;
	private searchIndexGeneration = 0;
	private searchIndexPromise: Promise<FuzzySearch<Video>> | null = null;

	constructor(
		prisma: PrismaClient,
		config: ConfigFile,
		logUncaughtException: (arg0: unknown) => Promise<number>
	) {
		this.server = Fastify({ logger: true });

		this.server.get<{
			Querystring: {
				page?: string;
				limit?: string;
				unread?: string;
				type?: string;
				search?: string;
			};
		}>("/api/feed", async (req, res) => {
			logRequest(req);

			if (req.headers.authorization !== config.expectedServerAuthorization) {
				res.status(401).send();
				return;
			}
			const pageParam = req.query.page;
			const limitParam = req.query.limit;
			const unreadParam = req.query.unread;
			const typesPre = req.query.type?.split(",") ?? [];
			const searchQuery = req.query.search?.trim();
			const types: VideoType[] = [];
			for (const type of typesPre) {
				if (type in VideoType) {
					types.push(type as VideoType);
				}
			}
			const page =
				pageParam == null ||
				!isNumeric(pageParam, {
					allowNegative: false,
					allowDecimal: false
				}) ||
				Number(pageParam) < 2
					? 1
					: Number(pageParam);
			const limit =
				limitParam == null ||
				!isNumeric(limitParam, {
					allowNegative: false,
					allowDecimal: false
				})
					? 25
					: Math.min(1000, Math.max(1, Number(limitParam)));
			const filter: {
				AND?: {
					unread?: boolean;
					type?: { in: VideoType[] };
				};
				NOT?: { availability?: VideoAvailability };
			} = {};
			if (unreadParam?.toLowerCase() == "true") {
				filter.AND = {
					unread: true
				};
			}
			if (types.length > 0) {
				if (filter.AND != undefined) {
					filter.AND.type = { in: types };
				} else {
					filter.AND = {
						type: {
							in: types
						}
					};
				}
			}
			if (!config.showSubscriberOnly) {
				filter.NOT = {
					availability: "subscriber_only"
				};
			}
			let documentsRaw: Video[];
			if (searchQuery == null || searchQuery.length === 0) {
				// More efficient to do pagination this way if there is no search query
				documentsRaw = await prisma.video.findMany({
					where: filter,
					skip: (page - 1) * limit,
					take: limit,
					orderBy: { date: "desc" }
				});
			} else {
				const searcher = await this.getSearchIndex(prisma);
				// The index covers every video, so apply the same filters that would
				// otherwise be passed to Prisma here.
				const results = searcher.search(searchQuery).filter((result) => {
					const video = result.item;
					if (unreadParam?.toLowerCase() == "true" && !video.unread) {
						return false;
					}
					if (types.length > 0 && !types.includes(video.type)) {
						return false;
					}
					if (
						!config.showSubscriberOnly &&
						video.availability === "subscriber_only"
					) {
						return false;
					}
					return true;
				});
				// Fuse already sorts by relevance; use date as a tie-breaker.
				results.sort(
					(a, b) =>
						(a.score ?? 0) - (b.score ?? 0) ||
						b.item.date.getTime() - a.item.date.getTime()
				);
				const skip = (page - 1) * limit;
				documentsRaw = results.slice(skip, skip + limit).map((r) => r.item);
			}
			const documents = documentsRaw.map((d) => {
				return {
					...d,
					timestampMS: d.date.getTime(),
					releaseTimestampMS: d.releaseDate?.getTime() ?? null
				};
			});
			res.status(200).send({
				success: true,
				documents: documents.map((d) =>
					Object.fromEntries(Object.entries(d).filter((e) => !e[0].startsWith("_")))
				)
			});
		});

		this.server.patch<{ Body: { read?: string[]; unread?: string[] } }>(
			"/api/read",
			async (req, res) => {
				logRequest(req);

				if (req.headers.authorization !== config.expectedServerAuthorization) {
					res.status(401).send();
					return;
				}
				const requestData = req.body;
				let modifiedCount = 0;
				if (requestData.read != undefined && requestData.read.length > 0) {
					if (requestData.read.length == 1) {
						await prisma.video.update({
							where: { videoId: requestData.read[0] },
							data: { unread: false }
						});
						modifiedCount++;
					} else {
						const result = await prisma.video.updateMany({
							where: { videoId: { in: requestData.read } },
							data: { unread: false }
						});
						modifiedCount += result.count;
					}
				}
				if (requestData.unread != undefined && requestData.unread.length > 0) {
					if (requestData.unread.length == 1) {
						await prisma.video.update({
							where: { videoId: requestData.unread[0] },
							data: { unread: true }
						});
						modifiedCount++;
					} else {
						const result = await prisma.video.updateMany({
							where: { videoId: { in: requestData.unread } },
							data: { unread: true }
						});
						modifiedCount += result.count;
					}
				}
				if (modifiedCount > 0) {
					this.invalidateSearchIndex();
				}
				res.status(200).send({ modifiedCount });
				return;
			}
		);

		this.server.setErrorHandler((error, _request, reply) => {
			console.error(error);
			logUncaughtException(error);
			reply.status(500).send("Internal Server Error");
		});

		this.server.setNotFoundHandler((req, reply) => {
			logRequest(req, true);
			reply.status(404).send();
		});

		this.server.listen(
			{ port: config.port, host: config.listenHostname },
			(err) => {
				if (err) {
					logUncaughtException(err);
					return;
				}
				console.log(
					`Fastify Server successfully listening on port ${config.port}.`
				);
			}
		);
	}

	public invalidateSearchIndex(): void {
		this.searchIndexGeneration++;
		this.searcher = null;
		this.searchIndexBuiltAt = 0;
		this.searchIndexPromise = null;
	}

	private getSearchIndex(prisma: PrismaClient): Promise<FuzzySearch<Video>> {
		if (
			this.searcher != null &&
			Date.now() - this.searchIndexBuiltAt <= SEARCH_INDEX_TTL_MS
		) {
			return Promise.resolve(this.searcher);
		}
		if (this.searchIndexPromise == null) {
			const generation = this.searchIndexGeneration;
			this.searchIndexPromise = this.buildSearchIndex(prisma, generation).finally(
				() => {
					this.searchIndexPromise = null;
				}
			);
		}
		return this.searchIndexPromise;
	}

	private async buildSearchIndex(
		prisma: PrismaClient,
		generation: number
	): Promise<FuzzySearch<Video>> {
		const allVideos = await prisma.video.findMany({
			orderBy: { date: "desc" }
		});
		const searcher = new FuzzySearch(allVideos, {
			keys: [
				{ name: "title", weight: 0.5 },
				{ name: "displayName", weight: 0.2 },
				{ name: "username", weight: 0.15 },
				{ name: "description", weight: 0.15 }
			],
			threshold: 0.4,
			ignoreLocation: true,
			minMatchCharLength: 2,
			includeScore: true
		});
		if (generation === this.searchIndexGeneration) {
			this.searcher = searcher;
			this.searchIndexBuiltAt = Date.now();
		}
		return searcher;
	}
}
