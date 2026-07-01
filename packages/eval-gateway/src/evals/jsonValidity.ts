export function isJsonValid(content: string): boolean {
  if (!content || content.trim() === "") return false;
  try {
    JSON.parse(content);
    return true;
  } catch {
    return false;
  }
}

export function contentOf(response: any): string {
  return response?.choices?.[0]?.message?.content ?? "";
}
