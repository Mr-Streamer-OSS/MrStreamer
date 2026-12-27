/** `time`, in Unix milliseconds, as XMLTV writes it in UTC: "20261002130000 +0000". */
export const xmltvUtc = (time: number) =>
  `${new Date(time).toISOString().slice(0, 19).replace(/[-T:]/g, "")} +0000`;
