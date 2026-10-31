/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Dashboard home page. Shows the status of each ADC and the list of
 * active alarms (currently placeholder data).
 */

const alarms = [
  {
    id: 1,
    title: "Process failed",
    timestamp: "2026-10-25 14:32:08",
    description: "ADC 1 stopped responding during the sampling routine.",
  },
  {
    id: 2,
    title: "Process failed",
    timestamp: "2026-10-25 14:18:47",
    description: "ADC 2 returned an out-of-range reading and was halted.",
  },
  {
    id: 3,
    title: "Process failed",
    timestamp: "2026-10-25 13:56:21",
    description: "ADC 3 lost its connection to the data bus.",
  },
  {
    id: 4,
    title: "Process failed",
    timestamp: "2026-10-25 13:41:05",
    description: "ADC 4 failed to complete calibration.",
  },
];

const adcs = [
  { id: 1, status: "Failed", reading: "-- V", timestamp: "14:32:08" },
  { id: 2, status: "Failed", reading: "5.82 V", timestamp: "14:18:47" },
  { id: 3, status: "Offline", reading: "-- V", timestamp: "13:56:21" },
  { id: 4, status: "Online", reading: "3.31 V", timestamp: "14:35:12" },
];

export default function DashboardPage() {
  return ( 
    <main aria-label="Dashboard" className="flex-1" >
      <div className="flex">
        <div className="flex-1 p-5">
          <h1>ADCs</h1>
          <div className="flex flex-wrap gap-4">
            {adcs.map((adc) => (
              <div
                key={adc.id}
                className="relative w-48 p-4 border-2 border-black bg-amber-100 text-black shadow-lg"
              >
                <button
                  type="button"
                  aria-label="Configure ADC"
                  className="absolute top-2 right-3 text-lg leading-none text-black"
                >
                  &#8942;
                </button>
                <h2 className="font-semibold">ADC {adc.id}</h2>
                <p className="text-xs">{adc.status}</p>
                <p className="mt-2 text-2xl font-semibold">{adc.reading}</p>
                <p className="text-xs">Last sample {adc.timestamp}</p>
                <a href="#" className="mt-2 inline-block text-sm underline">
                  Learn more
                </a>
              </div>
            ))}
          </div>
        </div>
        <div className="p-5">
          <h1>Alarms</h1>
          <div className="flex flex-col gap-4">
            {alarms.map((alarm) => (
              <div
                key={alarm.id}
                role="alert"
                className="relative w-80 p-4 pr-10 border-2 border-blackbg-red-100 text-black shadow-lg"
              >
                <button
                  type="button"
                  aria-label="Dismiss alarm"
                  className="absolute top-2 right-3 text-lg leading-none text-black"
                >
                  &times;
                </button>
                <h2 className="font-semibold">{alarm.title}</h2>
                <p className="text-xs">{alarm.timestamp}</p>
                <p className="mt-2 text-sm">{alarm.description}</p>
                <a href="#" className="mt-2 inline-block text-sm underline">
                  Learn more
                </a>
              </div>
            ))}
          </div>
        </div>
      </div>
    </main>
  );
}
