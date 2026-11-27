import { Injectable, computed, effect, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom, timeout } from 'rxjs';
import {
	API_BASE_URL,
	QUEUE_FALLBACK_MS,
	WS_URL,
	WS_TOPIC,
} from './api.config';
import {
	ExitMode,
	ExitRecord,
	QueueItem,
	Student,
	VanCall,
	VanDriver,
} from '../models/models';

export type Theme = 'dark' | 'light';

interface AlunoApi {
	id: number;
	nome: string;
	email?: string | null;
	matricula: string;
	fotoUrl?: string | null;
	ativo: boolean;
	cpf?: string | null;
	dataNascimento?: string | null;
	/** Palavra-chave de segurança (nome no back-end do aluno: "keyword"). */
	keyword?: string | null;
	palavraChave?: string | null;
	/** Responsável do aluno (qualquer parentesco). */
	responsavelNome?: string | null;
	responsavelParentesco?: string | null;
	responsavelTelefone?: string | null;
}

interface CartaoApi {
	id: number;
	uid: string;
	tipo: 'ALUNO' | 'RESPONSAVEL';
	ativo: boolean;
	alunoId?: number | null;
	responsavelId?: number | null;
}

interface ChamadaApi {
	id: number;
	alunoId: number;
	nomeExibicao: string;
	fotoUrl?: string | null;
	status: string;
	origem: string;
	criadoEm: string;
}

interface LeituraApi {
	confirmacaoNecessaria: boolean;
	alunos: Array<{ alunoId: number; nome: string; fotoUrl?: string | null }>;
	chamada: ChamadaApi | null;
	/** Preenchido por GET /cartoes/identificar (consulta sem registrar chamada). */
	aluno?: {
		alunoId: number;
		nome: string;
		fotoUrl?: string | null;
		detalhe?: string;
	} | null;
}

const STATE_KEY = 'portaria-state-v1';
const THEME_KEY = 'portaria-theme';
const STUDENT_META_KEY = 'portaria-student-meta-v1';
const VAN_DRIVERS_KEY = 'portaria-van-drivers-v1';

// Frames STOMP. As quebras de linha são REAIS (\n), não literais: sem isso o
// Spring nunca valida o frame e o WebSocket fica mudo (sem eventos na TV).
const STOMP_CONNECT =
	'CONNECT\naccept-version:1.2,1.1,1.0\nheart-beat:10000,10000\n\n';
const STOMP_SUBSCRIBE = 'SUBSCRIBE\nid:portaria-patio-0\ndestination:';
const STOMP_SUBSCRIBE_END = '\nack:auto\n\n';

const DEFAULT_VAN_DRIVERS: VanDriver[] = [
	{ id: 'VAN001', name: 'Marcos Almeida', plate: 'ABC-1D23', color: '#C8102E' },
	{ id: 'VAN002', name: 'Patrícia Ramos', plate: 'DEF-4G56', color: '#1769AA' },
];
type StudentMeta = {
	grade?: string;
	class?: string;
	parentName?: string;
	parentRelation?: string;
	guardianPhone?: string;
	keyword?: string;
	email?: string;
	cpf?: string;
	birthDate?: string;
	isVan?: boolean;
	vanDriverId?: string;
	avatarColor?: string;
	photo?: string | null;
};

@Injectable({ providedIn: 'root' })
export class PortariaService {
	readonly students = signal<Student[]>([]);
	readonly studentsLoading = signal(false);
	readonly apiError = signal('');
	readonly queue = signal<QueueItem[]>([]);
	readonly exits = signal<ExitRecord[]>([]);
	readonly vanDrivers = signal<VanDriver[]>(this.readVanDrivers());
	readonly vanCalls = signal<VanCall[]>([]);
	/** Compatibilidade com a TV e telas antigas: retorna a chamada ativa mais recente. */
	readonly vanCall = computed(() => {
		const calls = this.vanCalls();
		return calls.length ? calls[calls.length - 1] : null;
	});
	readonly theme = signal<Theme>(this.readTheme());

	private queueRefreshTimer?: ReturnType<typeof setTimeout>;
	private queueDebounceTimer?: ReturnType<typeof setTimeout>;
	/** A TV apenas exibe: não precisa de verificação periódica da fila. */
	private readonly isTv =
		typeof location !== 'undefined' &&
		location.hash.toLowerCase().startsWith('#tv');
	/**
	 * A fila é consultada por demanda: ao iniciar, no evento do WebSocket e, se o
	 * WebSocket estiver fora, por uma verificação de segurança a cada 5 s.
	 * Esse intervalo garante que a TV/lista atualize mesmo sem STOMP funcionando.
	 */
	private queueLoadInFlight = false;
	/**
	 * Alunos com chamada ATIVA agora (aguardando saída na fila).
	 * Bloqueia apenas o envio duplicado da mesma chamada (ex.: o leitor RFID
	 * lê o mesmo cartão duas vezes seguidas). A entrada é removida quando a
	 * saída é confirmada, liberando o aluno para ser chamado novamente.
	 */
	private readonly calledToday = new Set<string>();
	private studentsRetryTimer?: ReturnType<typeof setTimeout>;
	private studentsLoaded = false;
	private ws?: WebSocket;
	private wsHeartbeatTimer?: ReturnType<typeof setInterval>;
	private wsReconnectTimer?: ReturnType<typeof setTimeout>;
	private wsRetryDelay = 2000;
	readonly websocketConnected = signal(false);
	readonly wsUrl = WS_URL;

	constructor(private readonly http: HttpClient) {
		this.loadState();
		void this.loadStudents();
		void this.loadQueue();
		this.scheduleFallbackRefresh();
		this.connectWebSocket();

		effect(() =>
			document.documentElement.setAttribute('data-theme', this.theme()),
		);

		window.addEventListener('storage', (event) => {
			if (event.key === THEME_KEY) this.theme.set(this.readTheme());
			else if (event.key === STATE_KEY || event.key === null) {
				if (event.key === null) this.theme.set(this.readTheme());
				this.loadState();
			}
		});
	}

	private connectWebSocket(): void {
		if (typeof WebSocket === 'undefined') return;
		try {
			const socket = new WebSocket(WS_URL);
			this.ws = socket;

			socket.onopen = () => {
				this.wsRetryDelay = 2000;
				// Frames STOMP precisam de \n REAL (NULL como terminador).
				socket.send(`${STOMP_CONNECT}\u0000`);
			};

			socket.onmessage = (event: MessageEvent<string>) => {
				for (const rawFrame of String(event.data).split('\u0000')) {
					const frame = rawFrame.replace(/^\n+/, '');
					if (!frame.trim()) continue;
					const separator = frame.indexOf('\n\n');
					const headerText = separator >= 0 ? frame.slice(0, separator) : frame;
					const body = separator >= 0 ? frame.slice(separator + 2) : '';
					const command = headerText.split('\n', 1)[0];

					if (command === 'CONNECTED') {
						socket.send(
							`${STOMP_SUBSCRIBE}${WS_TOPIC}${STOMP_SUBSCRIBE_END}\u0000`,
						);
						this.websocketConnected.set(true);
						this.startHeartbeat(socket);
						// Ao (re)conectar, reconcilia a fila: eventos perdidos enquanto
						// o socket estava fora são recuperados aqui.
						this.refreshQueueSoon(0);
					} else if (command === 'MESSAGE') {
						this.onQueueChanged(body);
					} else if (command === 'ERROR') {
						console.error('Erro recebido do WebSocket STOMP:', body);
					}
				}
			};

			socket.onerror = () => {
				this.websocketConnected.set(false);
			};

			socket.onclose = () => {
				this.websocketConnected.set(false);
				this.stopHeartbeat();
				if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
				this.wsReconnectTimer = setTimeout(
					() => this.connectWebSocket(),
					this.wsRetryDelay,
				);
				this.wsRetryDelay = Math.min(this.wsRetryDelay * 2, 30000);
			};
		} catch (error) {
			this.websocketConnected.set(false);
			console.error('Não foi possível iniciar o WebSocket da portaria.', error);
		}
	}

	private startHeartbeat(socket: WebSocket): void {
		this.stopHeartbeat();
		this.wsHeartbeatTimer = setInterval(() => {
			if (socket.readyState === WebSocket.OPEN) socket.send('\n');
		}, 10000);
	}

	private stopHeartbeat(): void {
		if (this.wsHeartbeatTimer) clearInterval(this.wsHeartbeatTimer);
		this.wsHeartbeatTimer = undefined;
	}

	toggleTheme(): void {
		const next: Theme = this.theme() === 'dark' ? 'light' : 'dark';
		this.theme.set(next);
		try {
			localStorage.setItem(THEME_KEY, next);
		} catch {
			/* armazenamento opcional */
		}
	}

	private readTheme(): Theme {
		try {
			return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
		} catch {
			return 'dark';
		}
	}

	/**
	 * Resolve a URL da foto vinda do back-end para uma URL absoluta usável no <img>.
	 * Aceita URL completa (http/https), caminho relativo a partir da raiz da API
	 * (ex.: /uploads/xxx.jpg) ou apenas o nome do arquivo (ex.: abc123.jpg).
	 */
	resolveFotoUrl(fotoUrl?: string | null): string | undefined {
		if (!fotoUrl) return undefined;
		const value = fotoUrl.trim();
		if (!value) return undefined;
		if (/^https?:\/\//i.test(value)) return value;
		const origin = new URL(API_BASE_URL, location.origin).origin;
		if (value.startsWith('/')) return `${origin}${value}`;
		// Nome de arquivo puro: assume a pasta de uploads exposta pelo back-end.
		return `${origin}/uploads/${value}`;
	}

	private studentFromApi(aluno: AlunoApi, cards: CartaoApi[]): Student {
		// Até 2 cartões ativos por aluno: o mais antigo é o principal.
		const [card, card2] = cards
			.filter(
				(c) =>
					c.ativo &&
					c.tipo === 'ALUNO' &&
					Number(c.alunoId) === Number(aluno.id),
			)
			.sort((a, b) => a.id - b.id);
		const name = aluno.nome || 'Aluno sem nome';
		const meta = this.readStudentMeta()[String(aluno.id)] ?? {};
		return {
			id: String(aluno.id),
			name,
			// O DTO atual do back-end ainda não devolve a turma do aluno.
			grade: meta.grade || 'Não informado',
			class: meta.class || '—',
			parentName: aluno.responsavelNome || meta.parentName || 'Não informado',
			parentRelation:
				aluno.responsavelParentesco || meta.parentRelation || 'Responsável',
			rfidCard: card?.uid ?? '',
			rfidCardId: card?.id,
			rfidCard2: card2?.uid ?? '',
			rfidCard2Id: card2?.id,
			isVan: !!meta.isVan,
			vanDriverId: meta.isVan ? meta.vanDriverId : undefined,
			avatarColor: meta.avatarColor || '#C8102E',
			avatarInitials: name
				.split(' ')
				.filter(Boolean)
				.slice(0, 2)
				.map((p) => p[0])
				.join('')
				.toUpperCase(),
			// A foto vem do back-end (fotoUrl); o localStorage é apenas fallback.
			// Se a foto foi removida (meta.photo === null), não reaproveita o cache antigo.
			photo:
				meta.photo === null
					? undefined
					: this.resolveFotoUrl(aluno.fotoUrl) || meta.photo || undefined,
			email: aluno.email || meta.email || '',
			cpf: aluno.cpf || meta.cpf || '',
			birthDate: aluno.dataNascimento || meta.birthDate || '',
			guardianPhone: aluno.responsavelTelefone || meta.guardianPhone || '',
			keyword: aluno.keyword || aluno.palavraChave || meta.keyword || '',
		};
	}

	async loadStudents(): Promise<void> {
		this.studentsLoading.set(true);
		this.apiError.set('');
		try {
			const [alunos, cartoes] = await Promise.all([
				firstValueFrom(
					this.http
						.get<AlunoApi[]>(`${API_BASE_URL}/alunos`)
						.pipe(timeout(10000)),
				),
				firstValueFrom(
					this.http
						.get<CartaoApi[]>(`${API_BASE_URL}/cartoes`)
						.pipe(timeout(10000)),
				).catch(() => [] as CartaoApi[]),
			]);
			// O Spring pode devolver { content: [...] } (Page) em vez de um array.
			const lista: AlunoApi[] = Array.isArray(alunos)
				? alunos
				: Array.isArray((alunos as any)?.content)
					? ((alunos as any).content as AlunoApi[])
					: [];
			this.students.set(
				lista.map((aluno: AlunoApi) => this.studentFromApi(aluno, cartoes)),
			);
			this.studentsLoaded = true;
			this.apiError.set('');
		} catch (error: any) {
			const status = error?.status ?? 0;
			this.apiError.set(
				status === 0
					? `Sem conexão com a API em ${API_BASE_URL}. Verifique se o Spring Boot está ligado, se aceita conexões da rede (server.address=0.0.0.0) e se o firewall libera a porta.`
					: `A API respondeu ${status} em ${API_BASE_URL}/alunos. Confira se o CORS permite a origem ${location.origin}.`,
			);
			console.error('Falha ao carregar alunos da API', error);
			this.scheduleStudentsRetry();
		} finally {
			this.studentsLoading.set(false);
		}
	}

	/** Se a primeira carga falhar (back-end ainda subindo), tenta de novo. */
	private scheduleStudentsRetry(): void {
		if (this.studentsRetryTimer) clearTimeout(this.studentsRetryTimer);
		this.studentsRetryTimer = setTimeout(() => {
			this.studentsRetryTimer = undefined;
			void this.loadStudents();
		}, 5000);
	}

	private readStudentMeta(): Record<string, StudentMeta> {
		try {
			return JSON.parse(localStorage.getItem(STUDENT_META_KEY) ?? '{}');
		} catch {
			return {};
		}
	}

	private saveStudentMeta(id: string, data: StudentMeta): void {
		const all = this.readStudentMeta();
		all[id] = { ...(all[id] ?? {}), ...data };
		try {
			localStorage.setItem(STUDENT_META_KEY, JSON.stringify(all));
		} catch {
			/* armazenamento opcional */
		}
	}

	async addStudent(data: Omit<Student, 'id'>): Promise<Student> {
		// Fluxo atualizado: primeiro cadastra o aluno (sem foto) e depois envia a foto
		// separadamente via POST /api/alunos/{id}/foto (multipart/form-data).
		const payload = {
			nome: data.name.trim(),
			email: data.email?.trim() || null,
			cpf: data.cpf?.trim() || null,
			dataNascimento: data.birthDate || null,
			// Campo da palavra-chave no back-end é "keyword" no aluno.
			keyword: data.keyword?.trim() || null,
			// Categoria "Responsáveis": qualquer parentesco (mãe, pai, avó, tutor...).
			responsavelNome: data.parentName?.trim() || null,
			responsavelParentesco: data.parentRelation?.trim() || null,
			responsavelTelefone: data.guardianPhone?.trim() || null,
			// Cartões criados junto com o aluno: o 1º é obrigatório e o 2º é opcional.
			cartaoUid: this.cleanUid(data.rfidCard),
			cartaoUid2: this.cleanUid(data.rfidCard2) || null,
			matricula: `ALU${Date.now()}`,
			ativo: true,
		};
		if (!payload.cartaoUid) {
			throw new Error('O aluno precisa de pelo menos 1 cartão RFID.');
		}
		const created = await firstValueFrom(
			this.http.post<AlunoApi>(`${API_BASE_URL}/alunos`, payload),
		);
		this.saveStudentMeta(String(created.id), {
			grade: data.grade,
			class: data.class,
			parentName: data.parentName,
			parentRelation: data.parentRelation,
			guardianPhone: data.guardianPhone,
			keyword: data.keyword,
			email: data.email,
			cpf: data.cpf,
			birthDate: data.birthDate,
			isVan: data.isVan,
			vanDriverId: data.isVan ? data.vanDriverId : undefined,
			avatarColor: data.avatarColor,
			photo: data.photo,
		});
		if (data.photo?.startsWith('data:image/')) {
			await this.uploadFoto(String(created.id), data.photo);
		} else if (data.photo) {
			// Foto em URL externa (http/https): salva apenas a URL, sem upload multipart.
			this.saveStudentMeta(String(created.id), { photo: data.photo });
		}
		await this.loadStudents();
		const saved = this.students().find(
			(student) => student.id === String(created.id),
		);
		if (!saved)
			throw new Error(
				'O aluno foi criado, mas não apareceu na listagem após atualizar.',
			);
		return saved;
	}

	/**
	 * Remove a foto do aluno no back-end. Tenta primeiro DELETE /alunos/{id}/foto;
	 * se o endpoint não existir (404/405), faz fallback via PUT /alunos/{id} com
	 * fotoUrl nula e limpa o fallback local.
	 */
	private async deleteFoto(alunoId: string): Promise<void> {
		try {
			await firstValueFrom(
				this.http.delete(
					`${API_BASE_URL}/alunos/${encodeURIComponent(alunoId)}/foto`,
				),
			);
		} catch (error: any) {
			const status = error?.status;
			if (status !== 404 && status !== 405) {
				console.error('Falha ao remover a foto do aluno', error);
			}
			// Fallback: grava fotoUrl nula direto no cadastro do aluno.
			try {
				await firstValueFrom(
					this.http.put(
						`${API_BASE_URL}/alunos/${encodeURIComponent(alunoId)}`, 
						{ fotoUrl: null },
					),
				);
			} catch (fallbackError) {
				console.warn(
					'Back-end sem endpoint de remoção de foto; removendo apenas localmente.',
					fallbackError,
				);
			}
		}
		this.saveStudentMeta(alunoId, { photo: null });
	}

	/** Converte um data URL para File e envia via multipart para POST /alunos/{id}/foto. */
	private async uploadFoto(alunoId: string, dataUrl: string): Promise<void> {
		try {
			const file = this.dataUrlToFile(dataUrl, `aluno-${alunoId}.jpg`);
			const form = new FormData();
			form.append('foto', file);
			const updated = await firstValueFrom(
				this.http.post<AlunoApi>(
					`${API_BASE_URL}/alunos/${encodeURIComponent(alunoId)}/foto`,
					form,
				),
			);
			// Persiste a fotoUrl devolvida pelo back-end como fonte da verdade.
			if (updated?.fotoUrl) {
				this.saveStudentMeta(alunoId, {
					photo: this.resolveFotoUrl(updated.fotoUrl),
				});
			}
		} catch (error) {
			// O cadastro do aluno permanece válido mesmo se o upload da foto falhar.
			console.error('Falha ao enviar foto do aluno', error);
		}
	}

	private dataUrlToFile(dataUrl: string, filename: string): File {
		const [meta, base64] = dataUrl.split(',');
		const mime = meta.match(/:(.*?);/)?.[1] ?? 'image/jpeg';
		const bin = atob(base64);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return new File([bytes], filename, { type: mime });
	}

	async deleteStudent(id: string): Promise<void> {
		await firstValueFrom(
			this.http.delete(`${API_BASE_URL}/alunos/${encodeURIComponent(id)}`),
		);
		const all = this.readStudentMeta();
		delete all[id];
		try {
			localStorage.setItem(STUDENT_META_KEY, JSON.stringify(all));
		} catch {
			/* armazenamento opcional */
		}
		await this.loadStudents();
	}

	async updateStudent(student: Student): Promise<void> {
		const payload = {
			nome: student.name.trim(),
			email: student.email?.trim() || null,
			cpf: student.cpf?.trim() || null,
			dataNascimento: student.birthDate || null,
			// Campo da palavra-chave no back-end é "keyword" no aluno.
			keyword: student.keyword?.trim() || null,
			responsavelNome: student.parentName?.trim() || null,
			responsavelParentesco: student.parentRelation?.trim() || null,
			responsavelTelefone: student.guardianPhone?.trim() || null,
			matricula: `ALU${student.id}`,
			ativo: true,
		};
		await firstValueFrom(
			this.http.put(
				`${API_BASE_URL}/alunos/${encodeURIComponent(student.id)}`,
				payload,
			),
		);
		// Se a foto foi removida na edição (rascunho sem foto), apaga também no
		// back-end: sem isso o aluno continuaria aparecendo com a foto antiga.
		if (!student.photo) {
			await this.deleteFoto(student.id);
		}
		this.saveStudentMeta(student.id, {
			grade: student.grade,
			class: student.class,
			parentName: student.parentName,
			parentRelation: student.parentRelation,
			guardianPhone: student.guardianPhone,
			keyword: student.keyword,
			email: student.email,
			cpf: student.cpf,
			birthDate: student.birthDate,
			isVan: student.isVan,
			vanDriverId: student.isVan ? student.vanDriverId : undefined,
			avatarColor: student.avatarColor,
			photo: student.photo ?? null,
		});
		// A foto agora é enviada separadamente via multipart, nunca pelo PUT de dados.
		if (student.photo?.startsWith('data:image/')) {
			await this.uploadFoto(student.id, student.photo);
		} else if (!student.photo) {
			// Foto removida: não deixa o meta reaproveitar cache antigo na próxima carga.
			this.saveStudentMeta(student.id, { photo: null });
		}
		await this.loadStudents();
	}

	/** Vincula um cartão RFID (UID) a um aluno existente via POST /api/cartoes. */
	async registerCard(alunoId: string | number, uid: string): Promise<void> {
		const clean = uid.trim().toUpperCase().replace(/\s+/g, '');
		await firstValueFrom(
			this.http.post<CartaoApi>(`${API_BASE_URL}/cartoes`, {
				uid: clean,
				tipo: 'ALUNO',
				ativo: true,
				alunoId: Number(alunoId),
			}),
		);
	}

	/** Normaliza o UID: sem espaços e em maiúsculas (igual ao que o back-end grava). */
	private cleanUid(value?: string | null): string {
		return (value ?? '').trim().toUpperCase().replace(/\s+/g, '');
	}

	/**
	 * Sincroniza os cartões RFID do aluno na edição (máximo 2; só o principal é obrigatório).
	 * - Principal: troca o UID (PUT) ou cria (POST) se ainda não existir. Não pode ficar vazio.
	 * - Segundo: cria, troca ou remove (DELETE) quando o campo é esvaziado.
	 */
	async syncStudentCards(
		alunoId: string | number,
		current: { id1?: number; uid1?: string; id2?: number; uid2?: string },
		uid1Raw: string | undefined,
		uid2Raw: string | undefined,
	): Promise<void> {
		const uid1 = this.cleanUid(uid1Raw);
		const uid2 = this.cleanUid(uid2Raw);
		if (!uid1) throw new Error('O aluno precisa de pelo menos 1 cartão RFID.');
		if (uid2 && uid1 === uid2) {
			throw new Error('Os dois cartões precisam ter UIDs diferentes.');
		}
		const cartoes = `${API_BASE_URL}/cartoes`;

		// 1) Remove primeiro o 2º cartão esvaziado (o principal garante o mínimo de 1).
		if (current.id2 && !uid2) {
			await firstValueFrom(this.http.delete(`${cartoes}/${current.id2}`));
		}
		// 2) Principal.
		if (current.id1) {
			if (this.cleanUid(current.uid1) !== uid1) {
				await firstValueFrom(
					this.http.put(`${cartoes}/${current.id1}`, { uid: uid1 }),
				);
			}
		} else {
			await this.registerCard(alunoId, uid1);
		}
		// 3) Segundo cartão.
		if (uid2) {
			if (current.id2) {
				if (this.cleanUid(current.uid2) !== uid2) {
					await firstValueFrom(
						this.http.put(`${cartoes}/${current.id2}`, { uid: uid2 }),
					);
				}
			} else {
				await this.registerCard(alunoId, uid2);
			}
		}
	}

	/**
	 * Identifica um cartão SEM registrar chamada (consulta somente leitura).
	 * Nada vai para a fila nem para a TV antes do "Sim, é meu filho".
	 */
	async identifyCard(uid: string): Promise<LeituraApi> {
		const clean = uid.trim().toUpperCase().replace(/\s+/g, '');
		return firstValueFrom(
			this.http
				.get<LeituraApi>(`${API_BASE_URL}/cartoes/identificar`, {
					params: { uid: clean },
				})
				.pipe(timeout(10000)),
		);
	}

	async processRfidRead(
		uid: string,
		ponto: 'PORTARIA' | 'PORTAO' = 'PORTARIA',
	): Promise<LeituraApi> {
		// A leitura NÃO espera o refresh da fila: o fluxo de chamada responde na hora.
		// A fila é atualizada depois, em segundo plano, pelo gatilho do WebSocket.
		const result = await firstValueFrom(
			this.http.post<LeituraApi>(`${API_BASE_URL}/leituras`, { uid, ponto }),
		);
		if (result?.chamada) this.refreshQueueSoon();
		return result;
	}

	/**
	 * Chamada por CARTÃO DE ALUNO após o "Sim, é meu filho".
	 * Usa POST /leituras (fluxo de cartão do back-end, sem palavra-chave). Antes o
	 * front usava /chamadas/manual, que exige responsavelBusca + palavraChave e
	 * respondia 400, então a chamada nunca era registrada.
	 * O back-end é idempotente: se já houver chamada aguardando, devolve a existente.
	 */
	async callByStudentCard(uid: string, student?: Student): Promise<void> {
		const result = await firstValueFrom(
			this.http.post<LeituraApi>(`${API_BASE_URL}/leituras`, {
				uid: uid.trim().toUpperCase().replace(/\s+/g, ''),
				ponto: 'PORTARIA',
			}),
		);
		const call = result?.chamada;
		if (!call) {
			throw new Error('O back-end não registrou a chamada para este cartão.');
		}
		const alunoId = String(call.alunoId ?? student?.id ?? '');
		if (alunoId) this.calledToday.add(alunoId);
		const known = student ?? this.students().find((s) => s.id === alunoId);
		if (known) {
			const now = new Date();
			this.queue.update((items) => [
				{
					id: String(call.id ?? `LOCAL-${now.getTime()}`),
					student: known,
					queuedAt: call.criadoEm ? new Date(call.criadoEm) : now,
				},
				...items.filter((i) => i.student.id !== known.id),
			]);
		}
		this.refreshQueueSoon();
	}

	async confirmGuardianRead(uid: string, alunoId: number): Promise<void> {
		const call = await firstValueFrom(
			this.http.post<ChamadaApi>(`${API_BASE_URL}/leituras/confirmacao`, {
				// O back-end só ignora maiúsculas e bordas: remove espaços internos aqui.
				uid: uid.trim().toUpperCase().replace(/\s+/g, ''),
				alunoId,
			}),
		);
		this.calledToday.add(String(alunoId));
		if (call) this.refreshQueueSoon();
	}

	/**
	 * O aluno está com uma chamada pendente (na fila/na TV agora)?
	 * Falso quando a saída já foi confirmada — nesse caso o aluno PODE ser
	 * chamado de novo.
	 */
	isCalled(studentId: string | number): boolean {
		const id = String(studentId);
		return (
			this.calledToday.has(id) ||
			this.queue().some((item) => item.student.id === id)
		);
	}

	/** Libera o aluno após a saída confirmada, permitindo nova chamada. */
	private releaseCall(studentId: string): void {
		this.calledToday.delete(String(studentId));
	}

	/**
	 * Gatilho recebido pelo WebSocket. Só é chamado quando o back-end avisa que
	 * houve uma chamada confirmada — não existe mais consulta em intervalo curto.
	 * Vários eventos seguidos são agrupados numa única requisição.
	 */
	private onQueueChanged(body: string): void {
		// Eventos de início/fim de chamada de van sincronizam todas as telas.
		const event = this.parseVanEvent(body);
		if (event) {
			if (event.type === 'ended') {
				this.vanCalls.update((calls) => calls.filter((call) => call.driver.id !== event.driverId));
			} else if (event.call) {
				this.upsertVanCall(event.call);
			}
			this.saveState();
			return;
		}
		if (!this.isConfirmationEvent(body)) {
			console.debug('Evento WebSocket ignorado (não é confirmação):', body);
			return;
		}
		this.refreshQueueSoon();
	}

	/** Aceita os formatos de evento de van atuais e legados. */
	private parseVanEvent(body: string): { type: 'started'; call: VanCall } | { type: 'ended'; driverId: string } | null {
		if (!body?.trim()) return null;
		try {
			const data = JSON.parse(body);
			const eventType = String(data?.type ?? data?.event ?? '').toUpperCase();
			const endedId = data?.endedDriverId ?? data?.driverId ?? data?.vanCallEnded?.driverId;
			if (eventType.includes('END') || data?.vanCall === null || data?.vanCallEnded) {
				if (endedId != null) return { type: 'ended', driverId: String(endedId) };
				return null;
			}
			const driver = data?.vanCall?.driver ?? data?.driver;
			if (!driver?.id || !driver?.name) return null;
			return {
				type: 'started',
				call: {
					driver: {
						id: String(driver.id),
						name: String(driver.name),
						plate: String(driver.plate ?? ''),
						color: String(driver.color ?? '#C8102E'),
						phone: driver.phone ? String(driver.phone) : undefined,
					},
					calledAt: new Date(data?.vanCall?.calledAt ?? data?.calledAt ?? Date.now()),
				},
			};
		} catch {
			return null;
		}
	}

	private upsertVanCall(call: VanCall): void {
		this.vanCalls.update((calls) => [
			...calls.filter((existing) => existing.driver.id !== call.driver.id),
			call,
		]);
	}

	private isConfirmationEvent(body: string): boolean {
		const text = (body || '').trim().toLowerCase();
		// Corpo vazio é o formato mais comum de notificação STOMP: aceita.
		if (!text) return true;
		// Payload com dados do aluno/chamada também é uma notificação válida.
		if (text.startsWith('{') || text.startsWith('[')) return true;
		return /confirm|saida|chamada|called|queue|fila|patio/.test(text);
	}

	/** Atualiza a fila em segundo plano, agrupando eventos próximos. */
	private refreshQueueSoon(delay = 300): void {
		if (this.queueDebounceTimer) clearTimeout(this.queueDebounceTimer);
		this.queueDebounceTimer = setTimeout(() => {
			this.queueDebounceTimer = undefined;
			void this.loadQueue();
		}, delay);
	}

	private scheduleFallbackRefresh(): void {
		// Rede de segurança se o WebSocket estiver fora (ex.: SockJS no back-end).
		// Também roda na TV: senão as chamadas nunca apareceriam sem STOMP.
		if (this.queueRefreshTimer) clearTimeout(this.queueRefreshTimer);
		this.queueRefreshTimer = setTimeout(() => {
			if (!this.websocketConnected()) this.refreshQueueSoon(0);
			this.scheduleFallbackRefresh();
		}, QUEUE_FALLBACK_MS);
	}

	async loadQueue(): Promise<void> {
		// Evita requisições concorrentes a /api/chamadas.
		if (this.queueLoadInFlight) return;
		this.queueLoadInFlight = true;
		try {
			const calls = await firstValueFrom(
				this.http
					.get<ChamadaApi[]>(`${API_BASE_URL}/chamadas`)
					// Se o back-end não responder, libera o fluxo em vez de travar a fila.
					.pipe(timeout(8000)),
			);
			if (!Array.isArray(calls)) return;
			const students = this.students();
			const queue = calls.map((call) => {
				const existing = students.find(
					(student) => student.id === String(call.alunoId),
				);
				const name = call.nomeExibicao || existing?.name || 'Aluno';
				const student: Student = existing ?? {
					id: String(call.alunoId),
					name,
					grade: 'Não informado',
					class: '—',
					parentName: 'Não informado',
					parentRelation: 'Responsável',
					rfidCard: '',
					isVan: false,
					avatarColor: '#C8102E',
					photo: this.resolveFotoUrl(call.fotoUrl) || undefined,
					avatarInitials: name
						.split(' ')
						.filter(Boolean)
						.slice(0, 2)
						.map((p) => p[0])
						.join('')
						.toUpperCase(),
				};
				return {
					id: String(call.id),
					student: {
						...student,
						name: call.nomeExibicao || student.name,
						photo: this.resolveFotoUrl(call.fotoUrl) || student.photo,
					},
					queuedAt: new Date(call.criadoEm),
				};
			});
			this.queue.set(queue);
			// Sincroniza a trava com o estado real: quem saiu da fila no back-end
			// (saída confirmada) volta a poder ser chamado.
			const active = new Set(queue.map((item) => item.student.id));
			for (const id of [...this.calledToday]) {
				if (!active.has(id)) this.calledToday.delete(id);
			}
			for (const id of active) this.calledToday.add(id);
		} catch (error) {
			// A falha da fila NÃO limpa nem sobrescreve o erro de alunos:
			// são fluxos independentes e a portaria precisa seguir funcionando.
			console.warn('Falha ao atualizar a fila de chamadas', error);
		} finally {
			this.queueLoadInFlight = false;
		}
	}

	/**
	 * Registra a chamada manual (aparece na fila e na TV).
	 * Envia também o nome de quem busca e a palavra-chave digitada pela
	 * inspetora — o back-end valida a chave contra a cadastrada no aluno
	 * e registra o nome no evento de acesso.
	 */
	async callManual(student: Student, guardianName?: string, keyword?: string): Promise<void> {
		const body: Record<string, unknown> = { alunoId: Number(student.id) };
		// Campos do contrato atualizado do back-end: sempre enviamos quando
		// preenchidos. O servidor valida a palavra-chave.
		if (guardianName?.trim()) body['responsavelBusca'] = guardianName.trim();
		if (keyword?.trim()) body['palavraChave'] = keyword.trim();
		const call = await firstValueFrom(
			this.http.post<ChamadaApi>(`${API_BASE_URL}/chamadas/manual`, body),
		);
		this.calledToday.add(student.id);
		// Mostra o aluno na fila na hora e reconcilia em segundo plano.
		if (call) {
			const now = new Date();
			this.queue.update((items) => [
				{
					id: String(call.id ?? `LOCAL-${now.getTime()}`),
					student,
					queuedAt: call.criadoEm ? new Date(call.criadoEm) : now,
				},
				...items.filter((i) => i.student.id !== student.id),
			]);
		}
		this.refreshQueueSoon();
	}

	/**
	 * Confirma a saída do aluno registrando COMO ele saiu (van ou responsável).
	 * side = 'VAN': sai com o motorista da van vinculada ao aluno.
	 * side = 'RESPONSAVEL': sai com o responsável (ou outro adulto informado).
	 */
	async confirmExit(
		queueId: string,
		side: ExitMode = 'RESPONSAVEL',
		releasedToName?: string,
	): Promise<void> {
		const item = this.queue().find((x) => x.id === queueId);
		await firstValueFrom(
			this.http.post<ChamadaApi>(
				`${API_BASE_URL}/chamadas/${encodeURIComponent(queueId)}/saida`,
				{ formaSaida: side },
			),
		);
		// Remove da fila imediatamente, sem esperar o GET /api/chamadas.
		if (item) {
			// Saída confirmada: o aluno pode ser chamado novamente depois.
			this.releaseCall(item.student.id);
			this.queue.update((items) => items.filter((x) => x.id !== queueId));
			const driver = this.vanDrivers().find(
				(d) => d.id === item.student.vanDriverId,
			);
			const releasedTo =
				side === 'VAN'
					? driver?.name
						? `Van — ${driver.name}`
						: 'Van escolar'
					: releasedToName?.trim() || item.student.parentName || 'Responsável';
			this.exits.update((items) => [
				{
					id: `EX-${Date.now()}`,
					student: item.student,
					exitAt: new Date(),
					mode: side,
					releasedTo,
				},
				...items,
			]);
			if (side === 'VAN' && driver) this.endVanCall(driver.id);
		}
		this.saveState();
		// Reconcilia em segundo plano para refletir o estado real do back-end.
		this.refreshQueueSoon();
	}

	// ---------------------------------------------------------------------
	// Cadastro de vans / motoristas (mantido no navegador, pois o back-end
	// atual ainda não possui endpoint para motoristas).
	// ---------------------------------------------------------------------
	private readVanDrivers(): VanDriver[] {
		try {
			const parsed = JSON.parse(
				localStorage.getItem(VAN_DRIVERS_KEY) ?? 'null',
			);
			if (Array.isArray(parsed) && parsed.length) return parsed;
		} catch {
			/* JSON inválido: usa os padrões */
		}
		return DEFAULT_VAN_DRIVERS.map((d) => ({ ...d }));
	}

	private persistVanDrivers(): void {
		try {
			localStorage.setItem(VAN_DRIVERS_KEY, JSON.stringify(this.vanDrivers()));
		} catch {
			/* armazenamento opcional */
		}
	}

	driverName(driverId?: string): string {
		if (!driverId) return '';
		return this.vanDrivers().find((d) => d.id === driverId)?.name ?? '';
	}

	addVanDriver(data: {
		name: string;
		plate: string;
		phone?: string;
		color?: string;
	}): VanDriver {
		const driver: VanDriver = {
			id: `VAN${String(Date.now()).slice(-6)}`,
			name: data.name.trim(),
			plate: data.plate.trim().toUpperCase(),
			phone: data.phone?.trim() || undefined,
			color: data.color || '#C8102E',
		};
		this.vanDrivers.update((list) => [...list, driver]);
		this.persistVanDrivers();
		return driver;
	}

	updateVanDriver(
		driverId: string,
		data: { name: string; plate: string; phone?: string; color?: string },
	): void {
		this.vanDrivers.update((list) =>
			list.map((driver) =>
				driver.id === driverId
					? {
							...driver,
							name: data.name.trim(),
							plate: data.plate.trim().toUpperCase(),
							phone: data.phone?.trim() || undefined,
							color: data.color || driver.color,
						}
					: driver,
			),
		);
		this.persistVanDrivers();
	}

	removeVanDriver(driverId: string): void {
		this.vanDrivers.update((list) =>
			list.filter((driver) => driver.id !== driverId),
		);
		this.persistVanDrivers();
		// Remove o vínculo dos alunos com o motorista excluído.
		const students = this.students().filter(
			(student) => student.vanDriverId === driverId,
		);
		this.students.update((list) =>
			list.map((student) =>
				student.vanDriverId === driverId
					? { ...student, vanDriverId: undefined }
					: student,
			),
		);
		for (const student of students) {
			this.saveStudentMeta(student.id, { vanDriverId: undefined });
		}
	}

	studentsByDriver(driverId: string): Student[] {
		// O vínculo aluno/motorista é mantido no navegador (STUDENT_META_KEY),
		// pois o back-end atual ainda não possui esse relacionamento.
		return this.students().filter(
			(student) => student.isVan && student.vanDriverId === driverId,
		);
	}

	callDriver(driver: VanDriver): void {
		const call: VanCall = { driver, calledAt: new Date() };
		this.upsertVanCall(call);
		this.saveState();
		this.publishVanEvent({ type: 'VAN_CALL_STARTED', vanCall: { driver: call.driver, calledAt: call.calledAt.toISOString() } });
	}

	/** Encerra apenas a chamada do motorista informado e propaga o fim via STOMP. */
	endVanCall(driverId?: string): void {
		const calls = this.vanCalls();
		const targets = driverId ? calls.filter((call) => call.driver.id === driverId) : calls.slice(-1);
		if (!targets.length) return;
		this.vanCalls.update((items) => items.filter((call) => !targets.some((target) => target.driver.id === call.driver.id)));
		this.saveState();
		for (const call of targets) {
			this.publishVanEvent({ type: 'VAN_CALL_ENDED', endedDriverId: call.driver.id });
		}
	}

	private publishVanEvent(payload: Record<string, unknown>): void {
		const socket = this.ws;
		if (!socket || socket.readyState !== WebSocket.OPEN) {
			console.warn('Evento de van salvo localmente, mas WebSocket não está conectado; outras telas não serão atualizadas até a reconexão.');
			return;
		}
		const frame = `SEND\ndestination:${WS_TOPIC}\ncontent-type:application/json\n\n${JSON.stringify(payload)}\u0000`;
		try {
			socket.send(frame);
		} catch (error) {
			console.error('Falha ao publicar evento de van via STOMP:', error);
		}
	}

	private saveState(): void {
		const calls = this.vanCalls();
		const data = {
			exits: this.exits().map((i) => ({
				id: i.id,
				student: i.student,
				exitAt: i.exitAt.toISOString(),
				mode: i.mode,
				releasedTo: i.releasedTo,
			})),
			vanCalls: calls.map((call) => ({ driverId: call.driver.id, calledAt: call.calledAt.toISOString() })),
			// Mantido para ler estados antigos gravados por versões anteriores.
			vanCall: calls.length ? { driverId: calls[calls.length - 1].driver.id, calledAt: calls[calls.length - 1].calledAt.toISOString() } : null,
		};
		try {
			localStorage.setItem(STATE_KEY, JSON.stringify(data));
		} catch {
			/* armazenamento opcional */
		}
	}

	private loadState(): void {
		let data: any = null;
		try {
			data = JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null');
		} catch {
			/* JSON inválido */
		}
		const today = new Date().toDateString();
		const exits: ExitRecord[] = (data?.exits ?? [])
			.filter(
				(i: any) => i.student && new Date(i.exitAt).toDateString() === today,
			)
			.map((i: any) => ({
				id: i.id,
				student: i.student,
				exitAt: new Date(i.exitAt),
				mode: (i.mode === 'VAN' ? 'VAN' : 'RESPONSAVEL') as ExitMode,
				releasedTo: i.releasedTo || i.student?.parentName || 'Responsável',
			}));
		const savedCalls = Array.isArray(data?.vanCalls)
			? data.vanCalls
			: data?.vanCall ? [data.vanCall] : [];
		const vanCalls: VanCall[] = savedCalls.flatMap((saved: any) => {
			const driver = this.vanDrivers().find((d) => d.id === saved?.driverId);
			return driver && saved?.calledAt ? [{ driver, calledAt: new Date(saved.calledAt) }] : [];
		});
		this.exits.set(exits);
		this.vanCalls.set(vanCalls);
	}
}
