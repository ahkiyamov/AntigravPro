import axios from 'axios';

export const getBaseServerUrl = (): string => {
  const saved = localStorage.getItem('server_url');
  if (saved) return saved;

  const hostname = window.location.hostname;
  if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '') {
    // В облачном деплое (порт стандартный 80/443) используем текущий домен сайта
    if (window.location.port === '' || window.location.port === '80' || window.location.port === '443') {
      return window.location.origin;
    }
    return `http://${hostname}:5000`;
  }
  return 'http://192.168.1.38:5000';
};

export const API_BASE_URL = `${getBaseServerUrl()}/api`;

export const api = axios.create({
  baseURL: API_BASE_URL,
});

api.interceptors.request.use((config) => {
  config.baseURL = `${getBaseServerUrl()}/api`;
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
    }
    return Promise.reject(error);
  }
);

// Attachments are stored as paths like /uploads/ab12cd.jpg. The web client is
// served from the same origin, but the Capacitor shell runs on https://localhost,
// so relative paths have to be resolved against the API host explicitly.
export const resolveMediaUrl = (url: string): string => {
  if (!url) return url;
  if (/^(https?:|data:|blob:)/i.test(url)) return url;

  const base = getBaseServerUrl();
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`;
};

export interface UploadedAttachment {
  url: string;
  kind: 'image' | 'audio';
  mime: string;
  size: number;
}

export const uploadAttachment = async (blob: Blob, filename: string): Promise<UploadedAttachment> => {
  const form = new FormData();
  form.append('file', blob, filename);

  // No manual Content-Type: the browser adds the multipart boundary.
  const response = await api.post<UploadedAttachment>('/uploads', form);
  return response.data;
};
